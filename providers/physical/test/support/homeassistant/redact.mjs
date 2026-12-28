/** Shared by capture.mjs and by anything that rewrites fixtures. */
/**
 * HA puts credentials in ordinary state: a camera's `access_token` attribute, and `?token=` in its `entity_picture`
 * (rotating proxy tokens). They are replaced, so a fixture never carries anything credential-shaped.
 */
export function redact(value) {
  if (Array.isArray(value)) return value.map(redact);
  if (typeof value === "string") return value.replace(/([?&]token=)[^&"\s]+/g, "$1<redacted>");
  if (typeof value !== "object" || value === null) return value;
  return Object.fromEntries(Object.entries(value).map(([k, v]) => [k, k === "access_token" && typeof v === "string" ? "<redacted>" : redact(v)]));
}


/** Anything a fixture may not contain once redacted. */
export const TOKEN_SHAPED = /"access_token": "(?!<redacted>)|[?&]token=(?!<redacted>)/;
