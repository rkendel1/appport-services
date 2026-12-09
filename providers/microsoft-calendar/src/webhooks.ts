/**
 * Microsoft Graph change notifications.
 *
 * What Graph sends, and what this module relies on:
 *
 *   - A validation request when a subscription is created: `POST <notificationUrl>?validationToken=<token>` that must be
 *     answered 200 `text/plain` with the token within seconds. That is a handshake, not a notification: see
 *     `validationResponse` (the host's inbound route answers it).
 *   - Notifications: `POST` with JSON `{ value: [ … ] }`, possibly several per delivery, each with `subscriptionId`,
 *     `clientState`, and either `changeType` + `resourceData.id` (a change) or `lifecycleEvent` (`missed`,
 *     `reauthorizationRequired`, `subscriptionRemoved`).
 *   - No signature header and no timestamp (basic notifications). The only authenticator is `clientState`, chosen by the
 *     subscriber and echoed by Graph.
 *
 * So `clientState` is made unforgeable: `<nonce>.<base64url(HMAC-SHA256(secret, nonce))>` with the inbound integration's
 * signing secret. A delivery is accepted only when every notification's clientState verifies under a current secret
 * (constant-time). The host then also checks that the clientState equals the one stored for that subscription.
 *
 * Notifications are hints: they carry ids, never event data. A receiver syncs with the delta link.
 */
import { createHash, createHmac, randomBytes, timingSafeEqual } from "node:crypto";

import type { NormalizedProviderEvent, ProviderWebhookEvent, WebhookRefusal, WebhookRefusalReason } from "@appport/core";
import type { JsonValue } from "@appport/protocol";
import { s } from "@appport/schema";

import { notificationData } from "./schemas.js";

const LIFECYCLE_EVENTS = new Set(["missed", "reauthorizationRequired", "subscriptionRemoved"]);
const CHANGE_TYPES = new Set(["created", "updated", "deleted"]);

function refusal(reason: WebhookRefusalReason, message: string): WebhookRefusal {
  return { refused: true, reason, message };
}

function mac(secret: string, nonce: string): string {
  return createHmac("sha256", secret).update(`microsoftcalendar.clientState\u0000${nonce}`).digest("base64url");
}

/** A new clientState for a subscription: `<nonce>.<mac>` (66 characters; Graph allows 128). */
export function clientState(secret: string, nonce: string = randomBytes(16).toString("base64url")): string {
  if (!secret) throw new TypeError("secret is required");
  if (!/^[A-Za-z0-9_-]{16,40}$/.test(nonce)) throw new TypeError("nonce must be 16-40 base64url characters");
  return `${nonce}.${mac(secret, nonce)}`;
}

/** Whether a clientState was made with one of `secrets`. Constant-time; every secret is checked. */
export function verifyClientState(value: unknown, secrets: readonly string[]): boolean {
  if (typeof value !== "string") return false;
  const parts = /^([A-Za-z0-9_-]{16,40})\.([A-Za-z0-9_-]{43})$/.exec(value);
  if (!parts) return false;
  const presented = Buffer.from(parts[2]!, "utf8");
  let match = false;
  for (const secret of secrets) {
    if (typeof secret !== "string" || !secret) continue;
    const expected = Buffer.from(mac(secret, parts[1]!), "utf8");
    if (presented.length === expected.length && timingSafeEqual(presented, expected)) match = true;
  }
  return match;
}

/**
 * Graph's subscription validation request: when the inbound request carries `validationToken` in its query, the answer
 * Graph expects (200, text/plain, the token, unchanged). Null when it is not a validation request. The token is
 * bounded and must be printable; anything else is not echoed.
 */
export function validationResponse(query: URLSearchParams): { status: 200; contentType: "text/plain"; body: string } | null {
  const token = query.get("validationToken");
  if (token === null) return null;
  if (!token.length || token.length > 1024 || /[\u0000-\u001f\u007f]/.test(token)) return null;
  return { status: 200, contentType: "text/plain", body: token };
}

export interface GraphNotification {
  readonly subscriptionId: string;
  readonly kind: "change" | "lifecycle";
  readonly changeType: string | null;
  readonly lifecycleEvent: string | null;
  readonly resourceId: string | null;
  readonly subscriptionExpirationDateTime: string | null;
  readonly clientState: string;
}

/**
 * Verifies one delivery. The event id is sha256 of the body (Graph sends no delivery id): an identical redelivery is
 * deduplicated by the host; a notification Graph resends in another batch is not, and the receiver's sync is
 * idempotent for that reason. A delivery whose subscriptions have all expired is refused as `stale_timestamp`.
 */
export function verifyNotifications(raw: Uint8Array, _headers: Readonly<Record<string, string>>, secrets: readonly string[], now: Date): ProviderWebhookEvent | WebhookRefusal {
  try {
    if (!secrets.some((secret) => typeof secret === "string" && secret.length > 0)) return refusal("bad_signature", "no signing secret is configured");
    let body: any;
    try {
      body = JSON.parse(new TextDecoder("utf-8", { fatal: true }).decode(raw));
    } catch {
      return refusal("malformed", "the body is not JSON");
    }
    const values: unknown = body?.value;
    if (!Array.isArray(values) || values.length === 0 || values.length > 1000) return refusal("malformed", "not a Graph notification collection");
    const notifications: GraphNotification[] = [];
    for (const v of values as any[]) {
      if (typeof v?.subscriptionId !== "string" || !v.subscriptionId) return refusal("malformed", "a notification has no subscriptionId");
      const lifecycle = typeof v.lifecycleEvent === "string" ? v.lifecycleEvent : null;
      const changeType = typeof v.changeType === "string" ? v.changeType : null;
      if (lifecycle ? !LIFECYCLE_EVENTS.has(lifecycle) : !changeType || !changeType.split(",").every((c: string) => CHANGE_TYPES.has(c))) {
        return refusal("malformed", "a notification is neither a change nor a known lifecycle event");
      }
      if (typeof v.clientState !== "string") return refusal("missing_header", "a notification carries no clientState");
      if (!verifyClientState(v.clientState, secrets)) return refusal("bad_signature", "a notification's clientState does not verify");
      notifications.push({
        subscriptionId: v.subscriptionId,
        kind: lifecycle ? "lifecycle" : "change",
        changeType,
        lifecycleEvent: lifecycle,
        resourceId: typeof v.resourceData?.id === "string" ? v.resourceData.id : null,
        subscriptionExpirationDateTime: typeof v.subscriptionExpirationDateTime === "string" ? v.subscriptionExpirationDateTime : null,
        clientState: v.clientState
      });
    }
    const expirations = notifications.map((n) => (n.subscriptionExpirationDateTime ? Date.parse(n.subscriptionExpirationDateTime) : NaN));
    if (expirations.every((at) => Number.isFinite(at) && at <= now.getTime())) return refusal("stale_timestamp", "every subscription in the delivery had expired");
    const id = createHash("sha256").update(raw).digest("base64url");
    return { id, type: notifications.some((n) => n.kind === "lifecycle") ? "lifecycle" : "change", occurredAt: now.toISOString(), payload: { notifications } as unknown as JsonValue };
  } catch (error) {
    return refusal("malformed", `the delivery could not be read: ${error instanceof Error ? error.message : String(error)}`);
  }
}

/** The normalized events, by name (prefixed `microsoftcalendar.` by `normalize`). */
export const MICROSOFT_CALENDAR_EVENTS = {
  /** One delivery of change and/or lifecycle notifications (clientState removed). */
  notifications: s.object({ notifications: s.array(notificationData) })
} as const;

export function normalizeNotifications(event: ProviderWebhookEvent): NormalizedProviderEvent {
  const list = ((event.payload as { notifications?: GraphNotification[] } | null)?.notifications ?? []).map(({ clientState: _secretBound, ...rest }) => rest);
  return { type: "microsoftcalendar.notifications", data: { notifications: list } as unknown as JsonValue };
}
