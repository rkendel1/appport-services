import { sha256 } from "@appport/protocol";

/**
 * The id a command carries, and by which its result is known. Work it out and store it with the request before asking:
 * a result that comes after a timeout or a crash arrives as an event that names only this.
 * `principalId` is who the provider's host knows the caller as; an application calling over AppPort finds it in a receipt.
 */
export function invocationId(call: { readonly principalId: string; readonly idempotencyKey: string; readonly resource: string; readonly capability: string }): string {
  return sha256(JSON.stringify([call.principalId, call.idempotencyKey, call.resource, call.capability])).slice(0, 32);
}
