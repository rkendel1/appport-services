/**
 * Microsoft Calendar's calendar sync adapter: how a host's sync engine (AppPort Services' `CalendarSyncAdapter`
 * contract, `appport.calendar.event/1`) reads changes, subscribes, renews and reads notifications with this package's
 * own capabilities. Plain data and pure functions: no state, no credential, no secret.
 *
 * The shapes are declared here structurally; this package does not depend on AppPort Services. The host validates
 * every normalized event against its schema before recording it.
 */
import type { MicrosoftCalendarEvent } from "./schemas.js";
import { validationResponse, type GraphNotification } from "./webhooks.js";

/** Graph's documented maximum for Outlook event subscriptions has changed over time; this is the conservative value (4230 minutes). */
export const MAX_SUBSCRIPTION_SECONDS = 4230 * 60;

type Time = { kind: "date"; date: string } | { kind: "instant"; instant: string; timeZone: string | null };
type Response = "accepted" | "declined" | "tentative" | "needsAction" | "none";

export interface MicrosoftCalendarEventDraft {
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
  recurrence: { format: "graph"; pattern: Record<string, unknown>; range: Record<string, unknown> } | null;
  updatedAt: string | null;
  link: string | null;
  /** This package's projection of the event, unchanged (not authoritative; nothing the model drops is lost). Null on removals. */
  source: Record<string, unknown> | null;
}

const RESPONSES: Record<string, Response> = { accepted: "accepted", organizer: "accepted", declined: "declined", tentativelyAccepted: "tentative", notResponded: "needsAction", none: "none" };
const KINDS: Record<string, MicrosoftCalendarEventDraft["instanceKind"]> = { singleInstance: "single", seriesMaster: "series", occurrence: "occurrence", exception: "exception" };
const DAY_MS = 86_400_000;

/** A Graph UTC time (`2026-12-10T09:00:00.0000000`, zone UTC) as an ISO instant; null when it is not UTC. */
function utcInstant(value: { dateTime: string; timeZone: string }): string | null {
  if (!/^(UTC|Etc\/UTC|tzone:\/\/Microsoft\/Utc)$/i.test(value.timeZone)) return null;
  const at = Date.parse(`${value.dateTime.replace(/(\.\d{3})\d*$/, "$1")}Z`);
  return Number.isNaN(at) ? null : new Date(at).toISOString();
}

/**
 * An all-day event's date. Graph stores it as midnight in the event's own zone and answers it here in UTC, so the
 * local date is the nearest UTC midnight (exact for every zone within ±12 hours of UTC).
 */
function allDayDate(value: { dateTime: string; timeZone: string }): Time | null {
  const instant = utcInstant(value);
  if (!instant) return null;
  return { kind: "date", date: new Date(Math.round(Date.parse(instant) / DAY_MS) * DAY_MS).toISOString().slice(0, 10) };
}

export function toCalendarEventDraft(event: MicrosoftCalendarEvent, calendarId: string): MicrosoftCalendarEventDraft {
  const time = (value: { dateTime: string; timeZone: string }, zone: string | null): Time | null => {
    if (event.isAllDay) return allDayDate(value);
    const instant = utcInstant(value);
    return instant ? { kind: "instant", instant, timeZone: zone } : null;
  };
  return {
    calendarId,
    externalId: event.id,
    removed: false,
    version: event.changeKey ?? event.etag ?? event.lastModifiedDateTime ?? "unknown",
    iCalUid: event.iCalUId,
    status: event.isCancelled ? "cancelled" : "confirmed",
    title: event.subject,
    description: event.body,
    descriptionType: event.bodyContentType === "html" ? "html" : event.bodyContentType === "text" ? "text" : null,
    location: event.location,
    organizer: event.organizer ? { email: event.organizer.address, name: event.organizer.name } : null,
    attendees: event.attendees.map((a) => ({ email: a.address, name: a.name, response: RESPONSES[a.response ?? "none"] ?? "none", optional: a.type === "optional", resource: a.type === "resource" })),
    start: time(event.start, event.originalStartTimeZone),
    end: time(event.end, event.originalEndTimeZone),
    allDay: event.isAllDay,
    instanceKind: KINDS[event.type] ?? "single",
    seriesId: event.seriesMasterId,
    recurrence: event.recurrence ? { format: "graph", pattern: { ...event.recurrence.pattern }, range: { ...event.recurrence.range } } : null,
    updatedAt: event.lastModifiedDateTime,
    link: event.webLink,
    source: { ...event }
  };
}

function removedDraft(id: string, calendarId: string): MicrosoftCalendarEventDraft {
  return {
    calendarId, externalId: id, removed: true, version: "removed", iCalUid: null, status: "cancelled", title: null, description: null, descriptionType: null,
    location: null, organizer: null, attendees: [], start: null, end: null, allDay: false, instanceKind: "single", seriesId: null, recurrence: null, updatedAt: null, link: null, source: null
  };
}

const SIGNALS: Record<string, "missed" | "reauthorization_required" | "removed"> = { missed: "missed", reauthorizationRequired: "reauthorization_required", subscriptionRemoved: "removed" };

export const microsoftCalendarSync = Object.freeze({
  kind: "calendar" as const,
  provider: "microsoftcalendar",
  maxSubscriptionSeconds: MAX_SUBSCRIPTION_SECONDS,
  cursorExpiredCode: "microsoftcalendar.GONE",

  changes(request: { calendarId: string; cursor?: string; page?: string; window: { start: string; end: string } }) {
    const input = request.page ? { calendarId: request.calendarId, nextLink: request.page }
      : request.cursor ? { calendarId: request.calendarId, deltaLink: request.cursor }
      : { calendarId: request.calendarId, startDateTime: request.window.start, endDateTime: request.window.end };
    return { capability: "microsoftcalendar.events.delta", input };
  },

  readChanges(output: unknown, calendarId: string) {
    const page = output as { items: MicrosoftCalendarEvent[]; removed: string[]; nextLink: string | null; deltaLink: string | null };
    return {
      events: [...page.items.map((event) => toCalendarEventDraft(event, calendarId)), ...page.removed.map((id) => removedDraft(id, calendarId))],
      ...(page.nextLink ? { page: page.nextLink } : {}),
      ...(page.deltaLink ? { cursor: page.deltaLink } : {})
    };
  },

  subscribe(request: { calendarId: string; address: string; expiresAt: string; key: string; nonce: string; sign: (message: string) => string }) {
    // The same construction as `clientState(secret, nonce)`, computed by the host's signing function.
    const clientState = `${request.nonce}.${request.sign(`microsoftcalendar.clientState\u0000${request.nonce}`)}`;
    return {
      capability: "microsoftcalendar.subscriptions.create",
      input: { calendarId: request.calendarId, notificationUrl: request.address, lifecycleNotificationUrl: request.address, clientState, expirationDateTime: request.expiresAt },
      idempotencyKey: request.key,
      clientState
    };
  },

  readSubscription(output: unknown) {
    const subscription = output as { id: string; expirationDateTime: string };
    return { externalId: subscription.id, expiresAt: new Date(subscription.expirationDateTime).toISOString() };
  },

  renew(handle: { externalId: string }, expiresAt: string, key: string) {
    return { capability: "microsoftcalendar.subscriptions.renew", input: { subscriptionId: handle.externalId, expirationDateTime: expiresAt }, idempotencyKey: key };
  },

  readRenewal(output: unknown, handle: { externalId: string }) {
    const subscription = output as { expirationDateTime: string };
    return { externalId: handle.externalId, expiresAt: new Date(subscription.expirationDateTime).toISOString() };
  },

  unsubscribe(handle: { externalId: string }, key: string) {
    return { capability: "microsoftcalendar.subscriptions.delete", input: { subscriptionId: handle.externalId }, idempotencyKey: key };
  },

  notifications(event: { payload: unknown }) {
    const list = ((event.payload as { notifications?: GraphNotification[] } | null)?.notifications ?? []);
    return list.map((n) => ({
      externalId: n.subscriptionId,
      signal: n.kind === "change" ? "changed" as const : SIGNALS[n.lifecycleEvent ?? ""] ?? "missed" as const,
      clientState: n.clientState
    }));
  },

  handshake(query: URLSearchParams) {
    return validationResponse(query);
  }
});
