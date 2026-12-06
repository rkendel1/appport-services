/**
 * The `@appport/stripe` provider definition (`appport.provider/2`, RFC 0001).
 */
import { defineProvider, PROVIDER_CONTRACT_V2, type ApiKeyStrategy, type ProviderDefinition } from "@appport/core";
import { s, type Infer } from "@appport/schema";
import { detectStripeEnvironment, STRIPE_ENVIRONMENTS, STRIPE_KEY_PREFIX } from "./environment.js";
import { DEFAULT_API_BASE, DEFAULT_STRIPE_VERSION, DEFAULT_TIMEOUT_MS, type StripeRuntime } from "./http.js";
import { STRIPE_CAPABILITIES } from "./operations.js";
import { normalizeStripeEvent, STRIPE_EVENTS, verifyStripeWebhook } from "./webhooks.js";

export const STRIPE_PROVIDER_VERSION = "0.1.0";

/** Non-secret settings. Every field has a default. */
export const stripeConfiguration = s.object({
  apiBase: s.optional(s.string({ minLength: 1, description: `Stripe's API origin. Default ${DEFAULT_API_BASE}` })),
  stripeVersion: s.optional(s.string({ pattern: "^\\d{4}-\\d{2}-\\d{2}(\\.[a-z]+)?$", description: `The Stripe-Version header. Default ${DEFAULT_STRIPE_VERSION}` })),
  timeoutMs: s.optional(s.integer({ minimum: 100, maximum: 120_000, description: `Per-request timeout. Default ${DEFAULT_TIMEOUT_MS}` }))
});
export type StripeConfiguration = Infer<typeof stripeConfiguration>;

/** The API key a host keeps in custody and sends as `Authorization: Bearer <key>`. */
export const STRIPE_API_KEY_STRATEGY: ApiKeyStrategy = Object.freeze({
  kind: "apiKey",
  label: "Stripe secret key (sk_…) or restricted key (rk_…)",
  header: "Authorization",
  scheme: "Bearer",
  prefix: STRIPE_KEY_PREFIX
});

/** The runtime for a configuration: defaults applied, the API origin checked (https, or http on loopback). */
export function stripeRuntime(config: StripeConfiguration | undefined | null): StripeRuntime {
  const apiBase = config?.apiBase ?? DEFAULT_API_BASE;
  let url: URL;
  try {
    url = new URL(apiBase);
  } catch {
    throw new TypeError(`Stripe apiBase ${JSON.stringify(apiBase)} is not a URL`);
  }
  const loopback = url.hostname === "localhost" || url.hostname === "127.0.0.1" || url.hostname === "[::1]";
  if (url.protocol !== "https:" && !(url.protocol === "http:" && loopback)) throw new TypeError("Stripe apiBase must be https (http only on loopback, for a local simulator)");
  return Object.freeze({ apiBase: url.origin + url.pathname.replace(/\/+$/, ""), stripeVersion: config?.stripeVersion ?? DEFAULT_STRIPE_VERSION, timeoutMs: config?.timeoutMs ?? DEFAULT_TIMEOUT_MS });
}

export const stripe: ProviderDefinition<StripeConfiguration, StripeRuntime> = defineProvider<StripeConfiguration, StripeRuntime>({
  id: "stripe",
  version: STRIPE_PROVIDER_VERSION,
  contract: PROVIDER_CONTRACT_V2,
  description: "Stripe payments: customers, Checkout, payment intents, refunds, subscriptions and events, with Stripe-signed webhooks.",
  display: { name: "Stripe", icon: "stripe.svg", docs: "https://docs.stripe.com/api", category: "payments" },
  configuration: stripeConfiguration,
  connections: { owners: ["application"], strategies: [STRIPE_API_KEY_STRATEGY] },
  environments: { names: STRIPE_ENVIRONMENTS, detect: detectStripeEnvironment },
  capabilities: STRIPE_CAPABILITIES,
  webhooks: {
    verify: (raw, headers, secrets, now) => verifyStripeWebhook(raw, headers, secrets, now),
    normalize: (event) => normalizeStripeEvent(event),
    events: STRIPE_EVENTS
  },
  async start(context) {
    return { runtime: stripeRuntime(context.config), health: () => ({ state: "ready" as const }) };
  }
});

export default stripe;
