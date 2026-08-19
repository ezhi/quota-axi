import { successProvider } from "./common.js";
import { normalizeClaudeApiUsage } from "./claude.js";
import { normalizeCodexUsage } from "./codex.js";
import { normalizeGrokBillingJson } from "./grok.js";
import { normalizeKimiPayload } from "./kimi.js";
import type { ProviderId, ProviderQuota } from "../types.js";

/**
 * Optional read-only fallback that borrows an already-refreshed token from a
 * locally running CLIProxyAPI instead of reading a per-vendor credential store.
 *
 * quota-axi stays data-only here: it never refreshes, rotates, or writes a
 * credential. CLIProxyAPI already holds live tokens for its own routing, and
 * `POST /v0/management/api-call` lends one for a single upstream request by
 * substituting `$TOKEN$`. That is why this source can report a provider whose
 * local store has gone stale — it reads a different, independently maintained
 * credential, not a refreshed copy of the dead one.
 *
 * Entirely opt-in: with no management key configured the source is inert.
 */

const DEFAULT_BASE_URL = "http://127.0.0.1:8317";
const REQUEST_TIMEOUT_MS = 20_000;
const TOKEN_PLACEHOLDER = "$TOKEN$";

export const CLIPROXY_SOURCE = "cliproxy";

export type CliProxyConfig = { baseUrl: string; key: string };

type ParsedQuota = Omit<
  ProviderQuota,
  "provider" | "label" | "source" | "state"
> & { refreshedAt: string };

type Upstream = {
  /** Credential provider name as CLIProxyAPI reports it. */
  credentialProvider: string;
  label: string;
  url: string;
  header: Record<string, string>;
  parse: (body: string) => ParsedQuota;
};

/**
 * Upstream endpoints are the vendors' own first-party quota surfaces, requested
 * read-only. Bodies are handed to the adapters' existing normalizers so this
 * source adds no second parsing contract to keep in step.
 */
const UPSTREAMS: Partial<Record<ProviderId, Upstream>> = {
  claude: {
    credentialProvider: "claude",
    label: "Claude",
    url: "https://api.anthropic.com/api/oauth/usage",
    header: {
      Authorization: `Bearer ${TOKEN_PLACEHOLDER}`,
      "Content-Type": "application/json",
      "anthropic-beta": "oauth-2025-04-20",
    },
    parse: (body) => {
      const usage = normalizeClaudeApiUsage(parseJson(body));
      if (!usage) throw new Error("claude usage schema unrecognized");
      return usage;
    },
  },
  codex: {
    credentialProvider: "codex",
    label: "Codex",
    url: "https://chatgpt.com/backend-api/wham/usage",
    header: {
      Authorization: `Bearer ${TOKEN_PLACEHOLDER}`,
      "Content-Type": "application/json",
    },
    parse: (body) => {
      const usage = normalizeCodexUsage(parseJson(body));
      if (!usage) throw new Error("codex usage schema unrecognized");
      return usage;
    },
  },
  kimi: {
    credentialProvider: "kimi",
    label: "Kimi",
    url: "https://api.kimi.com/coding/v1/usages",
    header: { Authorization: `Bearer ${TOKEN_PLACEHOLDER}` },
    parse: (body) => {
      const { windows } = normalizeKimiPayload(parseJson(body));
      if (windows.length === 0)
        throw new Error("kimi usage reported no windows");
      return { windows, refreshedAt: new Date().toISOString() };
    },
  },
  grok: {
    credentialProvider: "xai",
    label: "Grok",
    url: "https://cli-chat-proxy.grok.com/v1/billing?format=credits",
    header: {
      Authorization: `Bearer ${TOKEN_PLACEHOLDER}`,
      "x-xai-token-auth": "xai-grok-cli",
      accept: "*/*",
    },
    parse: (body) => normalizeGrokBillingJson(parseJson(body)),
  },
};

export function resolveCliProxyConfig(
  environment: Readonly<Record<string, string | undefined>> = process.env,
): CliProxyConfig | undefined {
  const key = nonempty(environment.QUOTA_AXI_CLIPROXY_KEY);
  if (key === undefined) return undefined;
  const baseUrl =
    nonempty(environment.QUOTA_AXI_CLIPROXY_URL) ?? DEFAULT_BASE_URL;
  return { baseUrl: baseUrl.replace(/\/+$/, ""), key };
}

/**
 * Returns a fresh report when CLIProxyAPI can serve this provider, and
 * `undefined` for every "not available here" case, so a configured-but-idle
 * proxy never converts a provider's own verdict into an error.
 */
export async function fetchViaCliProxy(
  provider: ProviderId,
  environment: Readonly<Record<string, string | undefined>> = process.env,
): Promise<ProviderQuota | undefined> {
  const upstream = UPSTREAMS[provider];
  const config = resolveCliProxyConfig(environment);
  if (!upstream || !config) return undefined;

  let authIndex: string | undefined;
  try {
    authIndex = await findAuthIndex(config, upstream.credentialProvider);
  } catch {
    // An unreachable or unauthorized proxy is not a provider verdict.
    return undefined;
  }
  if (!authIndex) return undefined;

  let response: { statusCode: number; body: string };
  try {
    response = await apiCall(config, authIndex, upstream);
  } catch {
    return undefined;
  }
  if (response.statusCode !== 200) return undefined;

  // Past this point the proxy answered for real, so a parse failure is schema
  // drift on a live payload and must surface rather than be swallowed.
  const parsed = upstream.parse(response.body);
  return successProvider({
    ...parsed,
    provider,
    label: upstream.label,
    source: "cliproxy",
    sourcesTried: [CLIPROXY_SOURCE],
    attempts: [{ source: CLIPROXY_SOURCE, status: "success" }],
  });
}

async function findAuthIndex(
  config: CliProxyConfig,
  credentialProvider: string,
): Promise<string | undefined> {
  const listed = await managementRequest(
    config,
    "GET",
    "/v0/management/auth-files",
  );
  const files = objectValue(parseJson(listed))?.files;
  if (!Array.isArray(files)) throw new Error("auth-files schema unrecognized");
  for (const entry of files) {
    const file = objectValue(entry);
    if (!file || file.disabled === true) continue;
    if (stringValue(file.provider)?.toLowerCase() !== credentialProvider)
      continue;
    const authIndex = stringValue(file.auth_index);
    if (authIndex) return authIndex;
  }
  return undefined;
}

async function apiCall(
  config: CliProxyConfig,
  authIndex: string,
  upstream: Upstream,
): Promise<{ statusCode: number; body: string }> {
  const raw = await managementRequest(
    config,
    "POST",
    "/v0/management/api-call",
    {
      auth_index: authIndex,
      method: "GET",
      url: upstream.url,
      header: upstream.header,
    },
  );
  const result = objectValue(parseJson(raw));
  const statusCode = result?.status_code;
  const body = result?.body;
  if (typeof statusCode !== "number" || typeof body !== "string") {
    throw new Error("api-call schema unrecognized");
  }
  return { statusCode, body };
}

async function managementRequest(
  config: CliProxyConfig,
  method: "GET" | "POST",
  path: string,
  body?: unknown,
): Promise<string> {
  const controller = new AbortController();
  const timer = setTimeout(() => controller.abort(), REQUEST_TIMEOUT_MS);
  try {
    const response = await fetch(`${config.baseUrl}${path}`, {
      method,
      headers: {
        Authorization: `Bearer ${config.key}`,
        ...(body === undefined ? {} : { "Content-Type": "application/json" }),
      },
      ...(body === undefined ? {} : { body: JSON.stringify(body) }),
      signal: controller.signal,
    });
    if (!response.ok) {
      throw new Error(`cliproxy ${method} ${path}: ${response.status}`);
    }
    return await response.text();
  } finally {
    clearTimeout(timer);
  }
}

function parseJson(value: string): unknown {
  return JSON.parse(value) as unknown;
}

function nonempty(value: string | undefined): string | undefined {
  const trimmed = value?.trim();
  return trimmed ? trimmed : undefined;
}

function objectValue(value: unknown): Record<string, unknown> | undefined {
  return value !== null && typeof value === "object" && !Array.isArray(value)
    ? (value as Record<string, unknown>)
    : undefined;
}

function stringValue(value: unknown): string | undefined {
  return typeof value === "string" && value.length > 0 ? value : undefined;
}
