import { createHash } from "node:crypto";

/**
 * The id a command carries, and by which its result is known. Work it out and store it with the request before asking:
 * a result that comes after a timeout or a crash arrives as an event that names only this.
 */
export function invocationId(call: { readonly principalId: string; readonly idempotencyKey: string; readonly resource: string; readonly capability: string }): string {
  return createHash("sha256").update(JSON.stringify([call.principalId, call.idempotencyKey, call.resource, call.capability])).digest("hex").slice(0, 32);
}
