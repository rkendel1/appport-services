/**
 * The `@appport/prodigi` provider definition (`appport.provider/2`, RFC 0001).
 *
 * Environments: a Prodigi API key does not say whether it is a sandbox or a live key, so the environment is
 * configuration (`environment`, default `sandbox`), which chooses the API origin. A sandbox key sent to the live API
 * answers 401, and the reverse: the mismatch is refused by Prodigi, never silently crossed. No `environments.detect`
 * is declared because it could only guess.
 */
import { defineProvider, PROVIDER_CONTRACT_V2, type ApiKeyStrategy, type ProviderDefinition } from "@appport/core";
import { s, type Infer } from "@appport/schema";
import { DEFAULT_TIMEOUT_MS, PRODIGI_API_BASES, type ProdigiRuntime } from "./http.js";
import { PRODIGI_CAPABILITIES } from "./operations.js";

export const PRODIGI_PROVIDER_VERSION = "0.1.0";

export const prodigiConfiguration = s.object({
  environment: s.optional(s.enum(["sandbox", "live"] as const)),
  apiBase: s.optional(s.string({ minLength: 1, description: "Override the API origin (a local simulator). Default: the environment's" })),
  timeoutMs: s.optional(s.integer({ minimum: 100, maximum: 120_000, description: `Per-request timeout. Default ${DEFAULT_TIMEOUT_MS}` }))
});
export type ProdigiConfiguration = Infer<typeof prodigiConfiguration>;

/** The API key a host keeps in custody and sends as `X-API-Key: <key>`. */
export const PRODIGI_API_KEY_STRATEGY: ApiKeyStrategy = Object.freeze({
  kind: "apiKey",
  label: "Prodigi API key (dashboard → Settings → Integrations → API; sandbox and live keys differ)",
  header: "X-API-Key",
  // Prodigi wants the bare key. Hosts default a missing scheme to Bearer, so it is set to empty on purpose.
  scheme: ""
});

/** The runtime for a configuration: defaults applied, the API origin checked (https, or http on loopback). */
export function prodigiRuntime(config: ProdigiConfiguration | undefined | null): ProdigiRuntime {
  const environment = config?.environment ?? "sandbox";
  const apiBase = config?.apiBase ?? PRODIGI_API_BASES[environment];
  let url: URL;
  try {
    url = new URL(apiBase);
  } catch {
    throw new TypeError(`Prodigi apiBase ${JSON.stringify(apiBase)} is not a URL`);
  }
  const loopback = url.hostname === "localhost" || url.hostname === "127.0.0.1" || url.hostname === "[::1]";
  if (url.protocol !== "https:" && !(url.protocol === "http:" && loopback)) throw new TypeError("Prodigi apiBase must be https (http only on loopback, for a local simulator)");
  return Object.freeze({ environment, apiBase: url.origin + url.pathname.replace(/\/+$/, "").replace(/\/v4\.0$/, ""), timeoutMs: config?.timeoutMs ?? DEFAULT_TIMEOUT_MS });
}

export const prodigi: ProviderDefinition<ProdigiConfiguration, ProdigiRuntime> = defineProvider<ProdigiConfiguration, ProdigiRuntime>({
  id: "prodigi",
  version: PRODIGI_PROVIDER_VERSION,
  contract: PROVIDER_CONTRACT_V2,
  description: "Prodigi print-on-demand: product print areas, quotes, orders with tracking, and cancellation, through the host's connection.",
  display: { name: "Prodigi", icon: "prodigi.svg", docs: "https://www.prodigi.com/print-api/docs/reference/", category: "fulfillment" },
  configuration: prodigiConfiguration,
  connections: { owners: ["application"], strategies: [PRODIGI_API_KEY_STRATEGY] },
  capabilities: PRODIGI_CAPABILITIES,
  async start(context) {
    return { runtime: prodigiRuntime(context.config), health: () => ({ state: "ready" as const }) };
  }
});

export default prodigi;
