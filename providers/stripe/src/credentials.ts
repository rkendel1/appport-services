/**
 * Credential hygiene. The provider never holds a Stripe key (the host attaches it in `connection.fetch`), and these
 * guards keep one from passing through it by accident:
 *
 *   - an operation input that contains something shaped like a Stripe secret or restricted key, or a webhook signing
 *     secret, is refused before anything is recorded or sent (it would otherwise be stored in Stripe metadata, in the
 *     host's call record and in logs);
 *   - error messages and details are redacted (Stripe's 401 message echoes part of the key);
 *   - outputs are redacted, so a key someone stored in Stripe by other means is not handed back.
 */
const KEY_LIKE = /\b(?:sk|rk)_(?:test|live)_[A-Za-z0-9]{8,}|\bwhsec_[A-Za-z0-9]{8,}/;
const REDACT = /\b(sk|rk)_(test|live)_[A-Za-z0-9*]+|\bwhsec_[A-Za-z0-9*]+/g;

/** Whether a string carries something shaped like a Stripe API key or webhook secret. */
export function looksLikeCredential(value: string): boolean {
  return KEY_LIKE.test(value);
}

/** The string with every Stripe key or webhook secret (or masked fragment of one) replaced by `[redacted]`. */
export function redactCredentials(value: string): string {
  return value.replace(REDACT, (match, kind?: string, mode?: string) => (kind ? `${kind}_${mode}_[redacted]` : "whsec_[redacted]"));
}

/** The JSON path of the first string in `value` that looks like a credential, or undefined. */
export function findCredential(value: unknown, path = ""): string | undefined {
  if (typeof value === "string") return looksLikeCredential(value) ? path || "/" : undefined;
  if (Array.isArray(value)) {
    for (let i = 0; i < value.length; i++) {
      const found = findCredential(value[i], `${path}/${i}`);
      if (found) return found;
    }
    return undefined;
  }
  if (value && typeof value === "object") {
    for (const [key, child] of Object.entries(value)) {
      if (looksLikeCredential(key)) return `${path}/(key)`;
      const found = findCredential(child, `${path}/${key}`);
      if (found) return found;
    }
  }
  return undefined;
}

/** A deep copy with every string redacted. */
export function redactDeep<T>(value: T): T {
  if (typeof value === "string") return redactCredentials(value) as T;
  if (Array.isArray(value)) return value.map(redactDeep) as T;
  if (value && typeof value === "object") return Object.fromEntries(Object.entries(value).map(([k, v]) => [redactCredentials(k), redactDeep(v)])) as T;
  return value;
}
