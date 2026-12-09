/**
 * The calendar sync adapter for hosts that run one (AppPort Services' integration sync): how Google's incremental
 * sync, push channels and push notifications map onto the host's provider-independent sync contract. It names
 * capabilities and builds their inputs; the host invokes them through its own authorization, credential custody and
 * evidence, and owns the subscription state. Nothing here calls Google directly.
 *
 * Google specifics, recorded rather than hidden:
 *   - Sync covers the whole calendar: Google refuses timeMin/timeMax together with a sync token, so the host's window
 *     is not applied (a later round could not keep it). Deleted events arrive as `status: cancelled`.
 *   - A channel cannot be renewed: the host makes a new channel and stops the old one (no `renew` here).
 *   - The channel lifetime Google grants is its choice (the documented default for events is one week; the request
 *     `ttl` is a ceiling): `maxSubscriptionSeconds` asks for 7 days and the host renews from the answered expiration.
 *   - The notification carries no change details: every `exists`/`not_exists` notification is a hint to sync.
 */
import type { GoogleCalendarEvent } from "./schemas.js";
import { channelIdFor } from "./http.js";

/** Seven days: Google's documented default lifetime for event channels (not verified live). */
export const GOOGLE_MAX_CHANNEL_SECONDS = 7 * 24 * 3600;

type Time = { kind: "date"; date: string } | { kind: "instant"; instant: string; timeZone: string | null };
type Response = "accepted" | "declined" | "tentative" | "needsAction" | "none";

export interface GoogleCalendarEventDraft {
  calendarId: string;
  externalId: string;
  removed: boolean;
  version: string;
  iCalUid: string | null;
  status: "confirmed" | "tentative" | "cancelled";
  title: string | null;
  description: string | null;
  descriptionType: "text" | "html" | null;
  location: string | null;
  organizer: { email: string; name: string | null } | null;
  attendees: { email: string; name: string | null; response: Response; optional: boolean; resource: boolean }[];
  start: Time | null;
  end: Time | null;
  allDay: boolean;
  instanceKind: "single" | "series" | "occurrence" | "exception";
  seriesId: string | null;
  recurrence: { format: "rrule"; rules: string[] } | null;
  updatedAt: string | null;
  link: string | null;
  /** This package's projection of the event, unchanged (not authoritative; nothing the model drops is lost). Null on removals. */
  source: Record<string, unknown> | null;
}

const RESPONSES: Record<string, Response> = { accepted: "accepted", declined: "declined", tentative: "tentative", needsAction: "needsAction" };

function time(value: { dateTime: string | null; date: string | null; timeZone: string | null }): Time | null {
  if (value.date) return { kind: "date", date: value.date };
  if (!value.dateTime) return null;
  const at = Date.parse(value.dateTime);
  return Number.isNaN(at) ? null : { kind: "instant", instant: new Date(at).toISOString(), timeZone: value.timeZone };
}

/** A Google event as a normalized calendar event draft. A cancelled event is a removal. */
export function toGoogleCalendarEventDraft(event: GoogleCalendarEvent, calendarId: string): GoogleCalendarEventDraft {
  const removed = event.status === "cancelled";
  // Google does not mark instances of a series beyond recurringEventId: an instance with its own id is an occurrence
  // or a modified one (exception); they cannot be told apart from the event alone, so both are "occurrence".
  const instanceKind = event.recurrence?.length ? "series" : event.recurringEventId ? "occurrence" : "single";
  return {
    calendarId,
    externalId: event.id,
    removed,
    version: event.etag ?? event.updated ?? "unknown",
    iCalUid: event.iCalUID,
    status: event.status === "tentative" ? "tentative" : removed ? "cancelled" : "confirmed",
    title: event.summary,
    // Google stores descriptions as text that may contain HTML; the type is not declared.
    description: event.description,
    descriptionType: null,
    location: event.location,
    organizer: event.organizerEmail ? { email: event.organizerEmail, name: null } : null,
    attendees: event.attendees.map((a) => ({ email: a.email, name: a.displayName, response: RESPONSES[a.responseStatus ?? ""] ?? "none", optional: a.optional, resource: a.resource })),
    start: time(event.start),
    end: time(event.end),
    allDay: Boolean(event.start.date),
    instanceKind,
    seriesId: event.recurringEventId,
    recurrence: event.recurrence?.length ? { format: "rrule", rules: [...event.recurrence] } : null,
    updatedAt: event.updated,
    link: event.htmlLink,
    source: removed ? null : { ...event }
  };
}

interface PushPayload { channelId?: string; resourceState?: string }

export const googleCalendarSync = Object.freeze({
  kind: "calendar" as const,
  provider: "googlecalendar",
  maxSubscriptionSeconds: GOOGLE_MAX_CHANNEL_SECONDS,
  cursorExpiredCode: "googlecalendar.GONE",

  changes(request: { calendarId: string; cursor?: string; page?: string; window: { start: string; end: string } }) {
    // A round's later pages repeat its sync token with the page token, as Google's own sync samples do.
    const input: Record<string, unknown> = { calendarId: request.calendarId, maxResults: 250, showDeleted: true };
    if (request.cursor) input.syncToken = request.cursor;
    if (request.page) input.pageToken = request.page;
    return { capability: "googlecalendar.events.list", input };
  },

  readChanges(output: unknown, calendarId: string) {
    const page = output as { items: GoogleCalendarEvent[]; nextPageToken: string | null; nextSyncToken: string | null };
    return {
      events: page.items.map((event) => toGoogleCalendarEventDraft(event, calendarId)),
      ...(page.nextPageToken ? { page: page.nextPageToken } : {}),
      ...(page.nextSyncToken ? { cursor: page.nextSyncToken } : {})
    };
  },

  subscribe(request: { calendarId: string; address: string; ttlSeconds: number; key: string; sign: (message: string) => string }) {
    // The channel id is derived from the idempotency key by events.watch; the token is channelToken(secret, id),
    // computed by the host's signing function so the secret never reaches this adapter.
    const channelId = channelIdFor(request.calendarId, request.key);
    const token = request.sign(`googlecalendar.channel\u0000${channelId}`);
    return {
      capability: "googlecalendar.events.watch",
      input: { calendarId: request.calendarId, address: request.address, channelToken: token, ttlSeconds: request.ttlSeconds },
      idempotencyKey: request.key,
      clientState: token
    };
  },

  readSubscription(output: unknown, request: { expiresAt: string }) {
    const channel = output as { channelId: string; resourceId: string; expiration: string | null };
    return { externalId: channel.channelId, resourceId: channel.resourceId, expiresAt: channel.expiration ?? request.expiresAt };
  },

  unsubscribe(handle: { externalId: string; resourceId?: string }, key: string) {
    return { capability: "googlecalendar.channels.stop", input: { channelId: handle.externalId, resourceId: handle.resourceId ?? "" }, idempotencyKey: key };
  },

  notifications(event: { payload: unknown }) {
    // The channel token was verified by the webhook verifier (an HMAC over the channel id with the integration's
    // secret); a channel id cannot be forged without that secret, so no clientState is compared again here.
    const payload = (event.payload ?? {}) as PushPayload;
    if (!payload.channelId) return [];
    return [{ externalId: payload.channelId, signal: payload.resourceState === "sync" ? "sync" as const : "changed" as const }];
  }
});
