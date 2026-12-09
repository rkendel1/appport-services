/**
 * Google Calendar push notifications (events.watch channels).
 *
 * Google's push differs from a signed webhook, and this module does not pretend otherwise:
 *
 *   - The body is empty. A notification says only "something changed on this resource"; it carries no event data.
 *     It is a hint to sync (events.list with the last sync token), never data to trust.
 *   - There is no signature and no timestamp. The only authenticator is the channel `token` the watcher chose, which
 *     Google echoes in `X-Goog-Channel-Token`.
 *
 * So the token is made unforgeable: `channelToken(secret, channelId)` = base64url(HMAC-SHA256(secret, channel id)),
 * with the inbound integration's signing secret. A delivery is accepted only when its token matches the HMAC of its
 * own channel id under one of the current secrets (rotation), compared in constant time. A token is therefore bound to
 * one channel and useless for another, and nothing in the delivery can be accepted without the secret.
 *
 * Replay: Google numbers messages per channel (`X-Goog-Message-Number`); the event id is `<channel id>:<message
 * number>`, which the host's durable replay store deduplicates. A notification for a channel whose expiration has
 * passed is refused (`stale_timestamp`, the nearest contract reason): Google stops sending at expiration, so a later
 * delivery is a replay.
 */
import { createHmac, timingSafeEqual } from "node:crypto";

import type { NormalizedProviderEvent, ProviderWebhookEvent, WebhookRefusal, WebhookRefusalReason } from "@appport/core";
import type { JsonValue } from "@appport/protocol";

import { pushEventData } from "./schemas.js";

export const PUSH_HEADERS = {
  channelId: "x-goog-channel-id",
  token: "x-goog-channel-token",
  expiration: "x-goog-channel-expiration",
  resourceState: "x-goog-resource-state",
  resourceId: "x-goog-resource-id",
  resourceUri: "x-goog-resource-uri",
  messageNumber: "x-goog-message-number"
} as const;

const RESOURCE_STATES = new Set(["sync", "exists", "not_exists"]);

function refusal(reason: WebhookRefusalReason, message: string): WebhookRefusal {
  return { refused: true, reason, message };
}

function mac(secret: string, channelId: string): Buffer {
  return createHmac("sha256", secret).update(`googlecalendar.channel\u0000${channelId}`).digest();
}

/**
 * The verification token for a channel: pass it as `channelToken` to googlecalendar.events.watch. `secret` is the
 * signing secret of the inbound integration that receives the channel's notifications.
 */
export function channelToken(secret: string, channelId: string): string {
  if (!secret) throw new TypeError("secret is required");
  if (!channelId) throw new TypeError("channelId is required");
  return mac(secret, channelId).toString("base64url");
}

function get(headers: Readonly<Record<string, string>>, name: string): string | undefined {
  const value = headers[name];
  return typeof value === "string" && value.length > 0 ? value : undefined;
}

/**
 * Verifies one push notification. `headers` have lower-case names (the host's contract). Answers the event
 * `{ id: "<channel>:<message number>", type: "sync" | "exists" | "not_exists", occurredAt: now, payload }`, or a
 * refusal. Never throws.
 */
export function verifyPushNotification(_raw: Uint8Array, headers: Readonly<Record<string, string>>, secrets: readonly string[], now: Date): ProviderWebhookEvent | WebhookRefusal {
  try {
    const channelId = get(headers, PUSH_HEADERS.channelId);
    const token = get(headers, PUSH_HEADERS.token);
    const resourceState = get(headers, PUSH_HEADERS.resourceState);
    const resourceId = get(headers, PUSH_HEADERS.resourceId);
    const messageNumber = get(headers, PUSH_HEADERS.messageNumber);
    if (!channelId || !token) return refusal("missing_header", "missing X-Goog-Channel-ID or X-Goog-Channel-Token");
    if (!resourceState || !RESOURCE_STATES.has(resourceState) || !resourceId || !messageNumber || !/^\d{1,20}$/.test(messageNumber) || channelId.length > 64) {
      return refusal("malformed", "not a Google Calendar push notification (resource state, resource id, message number)");
    }
    const usable = secrets.filter((secret) => typeof secret === "string" && secret.length > 0);
    if (!usable.length) return refusal("bad_signature", "no signing secret is configured");
    const presented = Buffer.from(token, "utf8");
    let match = false;
    for (const secret of usable) {
      const expected = Buffer.from(mac(secret, channelId).toString("base64url"), "utf8");
      // Every secret is checked: no early exit that would tell which one matched.
      if (presented.length === expected.length && timingSafeEqual(presented, expected)) match = true;
    }
    if (!match) return refusal("bad_signature", "the channel token does not match any configured secret");
    const expirationHeader = get(headers, PUSH_HEADERS.expiration);
    let channelExpiration: string | null = null;
    if (expirationHeader) {
      const at = Date.parse(expirationHeader);
      if (Number.isNaN(at)) return refusal("malformed", "unreadable X-Goog-Channel-Expiration");
      if (at <= now.getTime()) return refusal("stale_timestamp", "the channel expired before this notification");
      channelExpiration = new Date(at).toISOString();
    }
    const payload = { channelId, resourceId, resourceState, messageNumber, channelExpiration };
    return { id: `${channelId}:${messageNumber}`, type: resourceState, occurredAt: now.toISOString(), payload };
  } catch (error) {
    return refusal("malformed", `the notification could not be read: ${error instanceof Error ? error.message : String(error)}`);
  }
}

/** The normalized events, by name (the provider prefix `googlecalendar.` is added by `normalize`). */
export const GOOGLE_CALENDAR_EVENTS = {
  /** A channel was opened (Google's first message, `sync`): nothing changed yet. */
  "channel.synced": pushEventData,
  /** Events of the watched calendar changed: list with the last sync token to learn what. */
  "events.changed": pushEventData
} as const;

export function normalizePushNotification(event: ProviderWebhookEvent): NormalizedProviderEvent {
  const p = (event.payload ?? {}) as Record<string, unknown>;
  const data = {
    channelId: String(p.channelId ?? ""),
    resourceId: String(p.resourceId ?? ""),
    resourceState: String(p.resourceState ?? event.type),
    messageNumber: String(p.messageNumber ?? ""),
    channelExpiration: typeof p.channelExpiration === "string" ? p.channelExpiration : null
  };
  return { type: event.type === "sync" ? "googlecalendar.channel.synced" : "googlecalendar.events.changed", data: data as unknown as JsonValue };
}
