/**
 * The guard for the real Stripe test-mode suite (`stripe-test-mode.test.ts`). Not shipped.
 *
 * Where it runs (DEC-5): only in the dedicated environment "AppPort provider sandbox", whose network proxy injects the
 * Stripe test key for api.stripe.com. The process itself holds no key: it sends the placeholder `sk_test_placeholder`
 * and the proxy replaces it. STRIPE_TEST_SECRET_KEY may still name a test key for a run outside that environment.
 *
 * Selection: APPPORT_STRIPE_TEST_MODE=1. Refusals, none of which can be bypassed by importing the suite directly or
 * by setting variables without the flag:
 *   - on import, whatever the flag: STRIPE_TEST_SECRET_KEY set to anything but a test-mode key (`sk_test_`/`rk_test_`);
 *   - when selected: any environment variable holding a live key (`sk_live_`/`rk_live_`), even one the suite never reads;
 *   - per request: a key that is not test mode, a host other than api.stripe.com, and, once any answer carries
 *     `livemode: true` (an injected live key), every further request. There is no fallback to any other key.
 * Messages never contain a key.
 */
import { MemoryProviderConnection, type ProviderHttpRequest } from "@appport/core";
import { detectStripeEnvironment } from "../src/environment.js";
import { STRIPE_API_KEY_STRATEGY } from "../src/provider.js";

export const SELECT_FLAG = "APPPORT_STRIPE_TEST_MODE";
export const KEY_VARIABLE = "STRIPE_TEST_SECRET_KEY";
export const PLACEHOLDER_KEY = "sk_test_placeholder";
export const STRIPE_HOST = "api.stripe.com";
const LIVE = /\b(?:sk|rk)_live_/;

export class RealModeRefused extends Error {
  constructor(message: string) {
    super(`Stripe real-mode suite refused: ${message}`);
    this.name = "RealModeRefused";
  }
}

/** Decides whether the suite runs and with which (test-mode) key value. Throws `RealModeRefused`; never returns a live key. */
export function resolveRealMode(env: Readonly<Record<string, string | undefined>>): { enabled: false; reason: string } | { enabled: true; key: string; placeholder: boolean } {
  const given = env[KEY_VARIABLE];
  if (given !== undefined && given !== "" && detectStripeEnvironment(given) !== "test") {
    throw new RealModeRefused(`${KEY_VARIABLE} is not a Stripe test-mode key (sk_test_… or rk_test_…); a live or unrecognised key is never used.`);
  }
  if (env[SELECT_FLAG] !== "1") return { enabled: false, reason: `${SELECT_FLAG}=1 is not set (opt-in: runs in the "AppPort provider sandbox" environment)` };
  const live = Object.entries(env).filter(([, value]) => typeof value === "string" && LIVE.test(value)).map(([name]) => name);
  if (live.length) throw new RealModeRefused(`the environment holds a live Stripe key (${live.join(", ")}); unset it before running against Stripe.`);
  const key = given ? given : PLACEHOLDER_KEY;
  return { enabled: true, key, placeholder: !given };
}

function assertTestKey(key: string): void {
  if (detectStripeEnvironment(key) !== "test") throw new RealModeRefused("a request was about to carry a key that is not test mode.");
}

function hasLivemode(value: unknown): boolean {
  if (!value || typeof value !== "object") return false;
  const o = value as Record<string, unknown>;
  if (o.livemode === true) return true;
  return Array.isArray(o.data) && o.data.some((item) => item && typeof item === "object" && (item as Record<string, unknown>).livemode === true);
}

/** Fetch for api.stripe.com only, with a test-mode key only, stopping for good at the first live-mode answer. */
export function createGuardedFetch(fetchImpl: typeof fetch = fetch) {
  const state = { liveSeen: false };
  const guarded = async (url: string, init: { method?: string; headers?: Record<string, string>; body?: string; signal?: AbortSignal }): Promise<Response> => {
    if (state.liveSeen) throw new RealModeRefused("Stripe answered a live-mode object earlier in this run; no further request is sent.");
    if (new URL(url).hostname !== STRIPE_HOST) throw new RealModeRefused(`requests go to ${STRIPE_HOST} only.`);
    const auth = Object.entries(init.headers ?? {}).find(([name]) => name.toLowerCase() === "authorization")?.[1] ?? "";
    assertTestKey(auth.replace(/^Bearer\s+/i, ""));
    const response = await fetchImpl(url, init);
    const text = await response.text();
    let parsed: unknown;
    try {
      parsed = JSON.parse(text);
    } catch {
      parsed = undefined;
    }
    if (hasLivemode(parsed)) {
      state.liveSeen = true;
      throw new RealModeRefused("Stripe answered a live-mode object: the credential in use is a live key. The run stops.");
    }
    return new Response(text, { status: response.status, headers: response.headers });
  };
  return Object.assign(guarded, { state });
}

/** The provider's connection for the real suite: the guarded fetch, with the (test-mode) key attached. */
export function guardedConnection(key: string, guardedFetch: ReturnType<typeof createGuardedFetch>): MemoryProviderConnection {
  assertTestKey(key);
  return new MemoryProviderConnection({
    id: "stripe-test-mode",
    strategy: STRIPE_API_KEY_STRATEGY,
    credential: key,
    respond: (request: ProviderHttpRequest) => guardedFetch(request.url, { method: request.method ?? "GET", headers: request.headers as Record<string, string>, ...(request.body !== undefined ? { body: request.body as string } : {}), ...(request.signal ? { signal: request.signal } : {}) })
  });
}
