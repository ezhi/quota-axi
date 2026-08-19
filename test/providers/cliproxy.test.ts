import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import { fetchQuota } from "../../src/commands.js";
import {
  CLIPROXY_SOURCE,
  fetchViaCliProxy,
  resolveCliProxyConfig,
} from "../../src/providers/cliproxy.js";
import { PROVIDERS } from "../../src/providers/index.js";
import type { ProviderQuota } from "../../src/types.js";

const CONFIG = {
  QUOTA_AXI_CLIPROXY_KEY: "test-management-key",
  QUOTA_AXI_CLIPROXY_URL: "http://127.0.0.1:8317",
};

// Shapes recorded from the live surfaces, identifiers redacted.
const KIMI_BODY = JSON.stringify({
  usage: {
    limit: "100",
    used: "29",
    remaining: "71",
    resetTime: "2026-08-17T05:53:45.525525Z",
  },
  limits: [
    {
      window: { duration: 300, timeUnit: "TIME_UNIT_MINUTE" },
      detail: {
        limit: "100",
        used: "16",
        remaining: "84",
        resetTime: "2026-08-16T18:53:45.525525Z",
      },
    },
  ],
});

const AUTH_FILES_BODY = JSON.stringify({
  files: [
    { auth_index: "kimi-0", provider: "kimi", email: "fixture@example.com" },
    { auth_index: "xai-0", provider: "xai" },
    { auth_index: "kimi-disabled", provider: "kimi", disabled: true },
  ],
});

type Call = { url: string; init?: RequestInit };

/** Stubs the two management endpoints; records what was sent. */
function stubProxy(
  upstream: { statusCode: number; body: string } | Error,
  authFiles = AUTH_FILES_BODY,
): Call[] {
  const calls: Call[] = [];
  vi.stubGlobal("fetch", async (url: string, init?: RequestInit) => {
    calls.push({ url: String(url), init });
    if (String(url).endsWith("/v0/management/auth-files")) {
      return new Response(authFiles, { status: 200 });
    }
    if (String(url).endsWith("/v0/management/api-call")) {
      if (upstream instanceof Error) throw upstream;
      // CLIProxyAPI reports the upstream result in snake_case.
      return new Response(
        JSON.stringify({
          status_code: upstream.statusCode,
          body: upstream.body,
        }),
        { status: 200 },
      );
    }
    throw new Error(`unexpected url ${String(url)}`);
  });
  return calls;
}

afterEach(() => {
  vi.unstubAllGlobals();
});

describe("CLIProxyAPI quota source", () => {
  it("is inert when no management key is configured", async () => {
    const calls = stubProxy({ statusCode: 200, body: KIMI_BODY });

    expect(resolveCliProxyConfig({})).toBeUndefined();
    await expect(fetchViaCliProxy("kimi", {})).resolves.toBeUndefined();
    expect(calls).toEqual([]);
  });

  it("defaults the base url and trims a trailing slash", () => {
    expect(resolveCliProxyConfig({ QUOTA_AXI_CLIPROXY_KEY: "k" })).toEqual({
      baseUrl: "http://127.0.0.1:8317",
      key: "k",
    });
    expect(
      resolveCliProxyConfig({
        QUOTA_AXI_CLIPROXY_KEY: "k",
        QUOTA_AXI_CLIPROXY_URL: "http://proxy.test:9000/",
      })?.baseUrl,
    ).toBe("http://proxy.test:9000");
  });

  it("borrows a token and reports a provider whose local store is stale", async () => {
    const calls = stubProxy({ statusCode: 200, body: KIMI_BODY });

    const report = await fetchViaCliProxy("kimi", CONFIG);

    expect(report).toMatchObject({
      provider: "kimi",
      source: "cliproxy",
      state: { status: "fresh", stale: false },
    });
    expect(report?.windows.length).toBeGreaterThan(0);
    expect(report?.attempts).toEqual([
      { source: CLIPROXY_SOURCE, status: "success" },
    ]);

    const apiCall = calls.find((call) => call.url.endsWith("/api-call"));
    const sent = JSON.parse(String(apiCall?.init?.body)) as Record<
      string,
      unknown
    >;
    expect(sent.auth_index).toBe("kimi-0");
    expect(sent.method).toBe("GET");
    expect(sent.url).toBe("https://api.kimi.com/coding/v1/usages");
    // The proxy substitutes the token; quota-axi never holds or refreshes one.
    expect(JSON.stringify(sent.header)).toContain("$TOKEN$");
  });

  it("sends only the management key, never a provider credential", async () => {
    const calls = stubProxy({ statusCode: 200, body: KIMI_BODY });

    await fetchViaCliProxy("kimi", CONFIG);

    for (const call of calls) {
      const headers = call.init?.headers as Record<string, string>;
      expect(headers.Authorization).toBe("Bearer test-management-key");
    }
  });

  it("returns undefined when the proxy holds no credential for the provider", async () => {
    stubProxy(
      { statusCode: 200, body: KIMI_BODY },
      JSON.stringify({ files: [{ auth_index: "codex-0", provider: "codex" }] }),
    );

    await expect(fetchViaCliProxy("kimi", CONFIG)).resolves.toBeUndefined();
  });

  it("skips a disabled credential rather than borrowing it", async () => {
    stubProxy(
      { statusCode: 200, body: KIMI_BODY },
      JSON.stringify({
        files: [{ auth_index: "kimi-0", provider: "kimi", disabled: true }],
      }),
    );

    await expect(fetchViaCliProxy("kimi", CONFIG)).resolves.toBeUndefined();
  });

  it("does not turn an unreachable proxy into a provider verdict", async () => {
    stubProxy(new Error("ECONNREFUSED"));

    await expect(fetchViaCliProxy("kimi", CONFIG)).resolves.toBeUndefined();
  });

  it("does not report a provider when the upstream call fails", async () => {
    stubProxy({ statusCode: 401, body: "unauthorized" });

    await expect(fetchViaCliProxy("kimi", CONFIG)).resolves.toBeUndefined();
  });

  it("fails loudly on schema drift in a successful upstream body", async () => {
    stubProxy({ statusCode: 200, body: JSON.stringify({ unexpected: true }) });

    await expect(fetchViaCliProxy("kimi", CONFIG)).rejects.toThrow();
  });

  it("has no upstream for a provider CLIProxyAPI does not serve", async () => {
    const calls = stubProxy({ statusCode: 200, body: KIMI_BODY });

    await expect(fetchViaCliProxy("cursor", CONFIG)).resolves.toBeUndefined();
    expect(calls).toEqual([]);
  });
});

describe("CLIProxyAPI fallback ordering", () => {
  const originalKey = process.env.QUOTA_AXI_CLIPROXY_KEY;
  const originalUrl = process.env.QUOTA_AXI_CLIPROXY_URL;

  beforeEach(() => {
    process.env.QUOTA_AXI_CLIPROXY_KEY = CONFIG.QUOTA_AXI_CLIPROXY_KEY;
    process.env.QUOTA_AXI_CLIPROXY_URL = CONFIG.QUOTA_AXI_CLIPROXY_URL;
  });

  afterEach(() => {
    vi.restoreAllMocks();
    if (originalKey === undefined) delete process.env.QUOTA_AXI_CLIPROXY_KEY;
    else process.env.QUOTA_AXI_CLIPROXY_KEY = originalKey;
    if (originalUrl === undefined) delete process.env.QUOTA_AXI_CLIPROXY_URL;
    else process.env.QUOTA_AXI_CLIPROXY_URL = originalUrl;
  });

  function kimiResult(overrides: Partial<ProviderQuota>): ProviderQuota {
    return {
      provider: "kimi",
      label: "Kimi",
      source: "unavailable",
      windows: [],
      state: {
        status: "auth_required",
        stale: false,
        sourcesTried: ["pi:kimi-coding"],
      },
      ...overrides,
    } as ProviderQuota;
  }

  it("does not consult the proxy when the provider answered fresh", async () => {
    const calls = stubProxy({ statusCode: 200, body: KIMI_BODY });
    vi.spyOn(PROVIDERS.kimi, "fetchQuota").mockResolvedValue(
      kimiResult({
        source: "api",
        windows: [
          {
            id: "weekly",
            label: "week",
            kind: "weekly",
            percentUsed: 5,
            percentRemaining: 95,
          },
        ],
        state: {
          status: "fresh",
          stale: false,
          sourcesTried: ["pi:kimi-coding"],
        },
      }),
    );

    const response = await fetchQuota(["kimi"], { allowKeychainPrompt: false });

    expect(response.providers[0]?.source).toBe("api");
    expect(calls).toEqual([]);
  });

  it("replaces a cached snapshot with the live borrowed reading", async () => {
    stubProxy({ statusCode: 200, body: KIMI_BODY });
    vi.spyOn(PROVIDERS.kimi, "fetchQuota").mockResolvedValue(
      kimiResult({
        source: "cache",
        state: {
          status: "stale",
          stale: true,
          sourcesTried: ["pi:kimi-coding", "cache"],
        },
      }),
    );

    const response = await fetchQuota(["kimi"], { allowKeychainPrompt: false });
    const kimi = response.providers[0];

    expect(kimi?.source).toBe("cliproxy");
    expect(kimi?.state.status).toBe("fresh");
    expect(kimi?.state.stale).toBe(false);
    expect(kimi?.windows.length).toBeGreaterThan(0);
    // Both the provider's own attempt and the borrowed one stay visible.
    expect(kimi?.state.sourcesTried).toContain("pi:kimi-coding");
    expect(kimi?.state.sourcesTried).toContain(CLIPROXY_SOURCE);
  });

  it("leaves the provider's own verdict when the proxy cannot answer", async () => {
    stubProxy(new Error("ECONNREFUSED"));
    const own = kimiResult({});
    vi.spyOn(PROVIDERS.kimi, "fetchQuota").mockResolvedValue(own);

    const response = await fetchQuota(["kimi"], { allowKeychainPrompt: false });

    expect(response.providers[0]?.state.status).toBe("auth_required");
    expect(response.providers[0]?.source).toBe("unavailable");
  });
});
