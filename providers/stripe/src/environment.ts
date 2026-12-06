/**
 * Live/test separation (RFC 0001 §5). A Stripe secret key (`sk_`) or restricted key (`rk_`) names its mode:
 * `sk_test_` / `rk_test_` are test mode, `sk_live_` / `rk_live_` are live mode. Anything else is unknown (null).
 *
 * SaaSKit decided `mode = key.startsWith("sk_live_") ? "live" : "test"`, so a live restricted key (`rk_live_`) was
 * treated as test mode. This detector reads the mode from the key's own prefix and answers null for a key it does
 * not recognise, never a guess.
 */
export type StripeEnvironment = "test" | "live";

export const STRIPE_ENVIRONMENTS = ["test", "live"] as const;

/** The shape of a Stripe secret or restricted API key, for a host to check a pasted value. */
export const STRIPE_KEY_PREFIX = /^(sk|rk)_(test|live)_/;

/** The environment a Stripe API key belongs to, or null when it is not a secret or restricted key. Never stores it. */
export function detectStripeEnvironment(credential: string): StripeEnvironment | null {
  if (typeof credential !== "string") return null;
  const match = STRIPE_KEY_PREFIX.exec(credential);
  return match ? (match[2] as StripeEnvironment) : null;
}
