/**
 * The typed shapes of the Google Calendar operations: real input and output schemas, never generic records.
 *
 * Inputs use Google's own field names (Calendar API v3), so what a caller writes is what Google receives. Outputs are
 * projections of Google's resources onto the fields declared here: a host validates them, and a caller depends on
 * nothing undeclared.
 */
import { s, type Infer } from "@appport/schema";

const calendarId = () => s.string({ minLength: 1, maxLength: 1024, description: "A calendar id, or \"primary\" for the connected account's primary calendar" });
const eventId = () => s.string({ minLength: 1, maxLength: 1024, description: "A Google Calendar event id" });
const nstr = () => s.nullable(s.string());

/** An event time: `dateTime` (RFC 3339) for a timed event, or `date` (yyyy-mm-dd) for an all-day event. */
export const eventTime = s.object({
  dateTime: s.optional(s.string({ minLength: 1, description: "RFC 3339 date-time" })),
  date: s.optional(s.string({ pattern: "^\\d{4}-\\d{2}-\\d{2}$", description: "yyyy-mm-dd, for all-day events" })),
  timeZone: s.optional(s.string({ minLength: 1, description: "IANA time zone, e.g. Europe/Zurich" }))
});

export const eventTimeOut = s.object({ dateTime: nstr(), date: nstr(), timeZone: nstr() });

export const attendeeIn = s.object({
  email: s.string({ minLength: 3, maxLength: 320 }),
  optional: s.optional(s.boolean())
});

export const attendeeOut = s.object({
  email: s.string(),
  displayName: nstr(),
  responseStatus: nstr(),
  optional: s.boolean(),
  /** A room or other resource. */
  resource: s.boolean()
});

/** RRULE, EXRULE, RDATE and EXDATE lines (RFC 5545), as Google stores them on a recurring event. */
const recurrenceLines = () => s.array(s.string({ minLength: 1, maxLength: 2048 }), { maxItems: 100 });

export const eventObject = s.object({
  id: s.string(),
  status: s.string({ description: "confirmed, tentative or cancelled" }),
  summary: nstr(),
  description: nstr(),
  location: nstr(),
  start: eventTimeOut,
  end: eventTimeOut,
  htmlLink: nstr(),
  created: nstr(),
  updated: nstr(),
  etag: nstr(),
  organizerEmail: nstr(),
  recurringEventId: nstr(),
  /** The series' recurrence lines (on a recurring event itself; null on single events and instances). */
  recurrence: s.nullable(recurrenceLines()),
  /** The RFC 5545 UID, shared by every instance of a series and across calendars. */
  iCalUID: nstr(),
  attendees: s.array(attendeeOut)
});
export type GoogleCalendarEvent = Infer<typeof eventObject>;

export const calendarObject = s.object({
  id: s.string(),
  summary: nstr(),
  description: nstr(),
  timeZone: nstr(),
  primary: s.boolean(),
  accessRole: s.string({ description: "owner, writer, reader or freeBusyReader" })
});
export type GoogleCalendar = Infer<typeof calendarObject>;

// ── Inputs and outputs per operation ─────────────────────────────────────────────────────────────

export const calendarsListInput = s.object({
  pageToken: s.optional(s.string({ minLength: 1 })),
  maxResults: s.optional(s.integer({ minimum: 1, maximum: 250 }))
});
export const calendarsListOutput = s.object({ items: s.array(calendarObject), nextPageToken: nstr() });

export const eventsListInput = s.object({
  calendarId: calendarId(),
  timeMin: s.optional(s.string({ minLength: 1, description: "RFC 3339; lower bound (exclusive) of an event's end" })),
  timeMax: s.optional(s.string({ minLength: 1, description: "RFC 3339; upper bound (exclusive) of an event's start" })),
  q: s.optional(s.string({ minLength: 1, maxLength: 1024 })),
  singleEvents: s.optional(s.boolean()),
  orderBy: s.optional(s.enum(["startTime", "updated"] as const)),
  pageToken: s.optional(s.string({ minLength: 1 })),
  maxResults: s.optional(s.integer({ minimum: 1, maximum: 2500 })),
  syncToken: s.optional(s.string({ minLength: 1, description: "From a previous nextSyncToken: only changes since then (incremental sync)" })),
  showDeleted: s.optional(s.boolean())
});
export const eventsListOutput = s.object({
  items: s.array(eventObject),
  nextPageToken: nstr(),
  nextSyncToken: nstr()
});

export const eventGetInput = s.object({
  calendarId: calendarId(),
  eventId: s.optional(eventId()),
  /** The `reference` an event was created with; its id is derived from it. One of eventId or reference is required. */
  reference: s.optional(s.string({ minLength: 1, maxLength: 255 }))
});
export const eventGetOutput = s.nullable(eventObject);

export const eventCreateInput = s.object({
  calendarId: calendarId(),
  /**
   * The caller's stable reference for this event (e.g. its booking id). The event id is derived from it, so creating
   * the same reference twice yields one event, across retries, keys and processes.
   */
  reference: s.string({ minLength: 1, maxLength: 255 }),
  summary: s.string({ minLength: 1, maxLength: 1024 }),
  description: s.optional(s.string({ maxLength: 8192 })),
  location: s.optional(s.string({ maxLength: 1024 })),
  start: eventTime,
  end: eventTime,
  attendees: s.optional(s.array(attendeeIn)),
  recurrence: s.optional(recurrenceLines()),
  sendUpdates: s.optional(s.enum(["all", "externalOnly", "none"] as const))
});

export const eventUpdateInput = s.object({
  calendarId: calendarId(),
  eventId: eventId(),
  summary: s.optional(s.string({ minLength: 1, maxLength: 1024 })),
  description: s.optional(s.string({ maxLength: 8192 })),
  location: s.optional(s.string({ maxLength: 1024 })),
  start: s.optional(eventTime),
  end: s.optional(eventTime),
  attendees: s.optional(s.array(attendeeIn)),
  sendUpdates: s.optional(s.enum(["all", "externalOnly", "none"] as const)),
  /** Optimistic concurrency: the update is refused (CONFLICT) when the event changed since this etag. */
  ifMatch: s.optional(s.string({ minLength: 1 }))
});

export const eventDeleteInput = s.object({
  calendarId: calendarId(),
  eventId: eventId(),
  sendUpdates: s.optional(s.enum(["all", "externalOnly", "none"] as const))
});
export const eventDeleteOutput = s.object({ deleted: s.boolean(), alreadyDeleted: s.boolean() });

export const freeBusyInput = s.object({
  timeMin: s.string({ minLength: 1 }),
  timeMax: s.string({ minLength: 1 }),
  timeZone: s.optional(s.string({ minLength: 1 })),
  calendarIds: s.array(calendarId(), { minItems: 1, maxItems: 50 })
});
export const freeBusyOutput = s.object({
  calendars: s.array(s.object({
    calendarId: s.string(),
    busy: s.array(s.object({ start: s.string(), end: s.string() })),
    errors: s.array(s.string())
  }))
});

export const watchInput = s.object({
  calendarId: calendarId(),
  /** The HTTPS endpoint Google posts notifications to (the host's inbound webhook URL for this integration). */
  address: s.string({ minLength: 9, pattern: "^https://", description: "HTTPS endpoint for push notifications" }),
  /**
   * The channel's verification token: `channelToken(signingSecret, channelId)` computed by the host from the inbound
   * integration's signing secret (see README). Google returns it on every notification.
   */
  channelToken: s.string({ minLength: 32, maxLength: 256 }),
  ttlSeconds: s.optional(s.integer({ minimum: 60, maximum: 2_592_000 }))
});
export const watchOutput = s.object({
  channelId: s.string(),
  resourceId: s.string(),
  expiration: nstr()
});

export const stopInput = s.object({ channelId: s.string({ minLength: 1, maxLength: 64 }), resourceId: s.string({ minLength: 1 }) });
export const stopOutput = s.object({ stopped: s.boolean() });

// ── Normalized push events ───────────────────────────────────────────────────────────────────────

export const pushEventData = s.object({
  channelId: s.string(),
  resourceId: s.string(),
  resourceState: s.string({ description: "sync, exists or not_exists" }),
  messageNumber: s.string(),
  channelExpiration: nstr()
});
