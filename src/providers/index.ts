import { claudeAdapter } from "./claude.js";
import { codexAdapter } from "./codex.js";
import { copilotAdapter } from "./copilot.js";
import { cursorAdapter } from "./cursor.js";
import { grokAdapter } from "./grok.js";
import { kimiAdapter } from "./kimi.js";
import {
  PROVIDER_IDS,
  type ProviderAdapter,
  type ProviderId,
} from "../types.js";

export const PROVIDERS: Record<ProviderId, ProviderAdapter> = {
  claude: claudeAdapter,
  codex: codexAdapter,
  cursor: cursorAdapter,
  copilot: copilotAdapter,
  grok: grokAdapter,
  kimi: kimiAdapter,
};

export function parseProviders(value: string | undefined): ProviderId[] {
  if (!value) return [...PROVIDER_IDS];
  const providers = value
    .split(",")
    .map((item) => item.trim())
    .filter(Boolean);
  const invalid = providers.find((provider) => !isProviderId(provider));
  if (invalid) {
    throw new Error(`unsupported provider: ${invalid}`);
  }
  return [...new Set(providers)] as ProviderId[];
}

function isProviderId(value: string): value is ProviderId {
  return PROVIDER_IDS.includes(value as ProviderId);
}

/**
 * Providers the user has permanently opted out of, from
 * `QUOTA_AXI_EXCLUDE_PROVIDERS`. Honored only when a call passes no explicit
 * `--provider` scope, so naming a provider always still inspects it: this
 * removes noise from the default report, it does not make a provider
 * unreachable.
 */
export function parseExcludedProviders(
  value: string | undefined,
): ProviderId[] {
  if (!value) return [];
  const providers = value
    .split(",")
    .map((item) => item.trim())
    .filter(Boolean);
  const invalid = providers.find((provider) => !isProviderId(provider));
  if (invalid) {
    throw new Error(`unsupported excluded provider: ${invalid}`);
  }
  return [...new Set(providers)] as ProviderId[];
}

export function applyProviderExclusions(
  base: readonly ProviderId[],
  excluded: readonly ProviderId[],
): ProviderId[] {
  return base.filter((provider) => !excluded.includes(provider));
}
