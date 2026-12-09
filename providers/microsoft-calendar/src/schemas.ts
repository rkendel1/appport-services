/**
 * The typed shapes of the Microsoft Calendar operations. Inputs use Graph's names where a caller writes them
 * (`subject`, `isAllDay`); outputs are projections of Graph resources onto the fields declared here.
 *
 * Times: every answer is requested in UTC (`Prefer: outlook.timezone="UTC"`), so `start.dateTime` / `end.dateTime`
 * are UTC wall-clock times (Graph omits the offset) with `timeZone: "UTC"`. The event's own zone is in
 * `originalStartTimeZone` / `originalEndTimeZone` (Graph may answer a Windows zone name, e.g. "Pacific Standard Time").
 */
import { s, type Infer } from "@appport/schema";

const nstr = () => s.nullable(s.string());
const calendarId = () => s.string({ minLength: 1, maxLength: 1024, description: 'A calendar id, or "default" for the mailbox\'s default calendar' });
const eventId = () => s.string({ minLength: 1, maxLength: 1024, description: "A Graph event id" });

/** A time as Graph takes it: a local date-time and the zone it is in (IANA or Windows name). */
export const dateTimeTimeZone = s.object({
  dateTime: s.string({ minLength: 1, description: "yyyy-mm-ddThh:mm:ss (no offset)" }),
  timeZone: s.string({ minLength: 1, description: "e.g. UTC, Europe/Zurich, Pacific Standard Time" })
});

export const recurrencePattern = s.object({
  type: s.string({ description: "daily, weekly, absoluteMonthly, relativeMonthly, absoluteYearly, relativeYearly" }),
  interval: s.integer(),
  daysOfWeek: s.optional(s.array(s.string())),
  dayOfMonth: s.optional(s.integer()),
  month: s.optional(s.integer()),
  index: s.optional(s.string()),
  firstDayOfWeek: s.optional(s.string())
});
export const recurrenceRange = s.object({
  type: s.string({ description: "endDate, noEnd, numbered" }),
  startDate: s.string(),
  endDate: s.optional(s.string()),
  numberOfOccurrences: s.optional(s.integer()),
  recurrenceTimeZone: s.optional(s.string())
});
export const recurrence = s.object({ pattern: recurrencePattern, range: recurrenceRange });

export const attendeeOut = s.object({
  address: s.string(),
  name: nstr(),
  type: s.string({ description: "required, optional or resource" }),
  response: nstr()
});

export const eventObject = s.object({
  id: s.string(),
  subject: nstr(),
  body: nstr(),
  bodyContentType: nstr(),
  location: nstr(),
  start: dateTimeTimeZone,
  end: dateTimeTimeZone,
  originalStartTimeZone: nstr(),
  originalEndTimeZone: nstr(),
  isAllDay: s.boolean(),
  isCancelled: s.boolean(),
  showAs: nstr(),
  type: s.string({ description: "singleInstance, occurrence, exception or seriesMaster" }),
  seriesMasterId: nstr(),
  recurrence: s.nullable(recurrence),
  organizer: s.nullable(s.object({ address: s.string(), name: nstr() })),
  attendees: s.array(attendeeOut),
  webLink: nstr(),
  createdDateTime: nstr(),
  lastModifiedDateTime: nstr(),
  changeKey: nstr(),
  etag: nstr(),
  iCalUId: nstr(),
  transactionId: nstr()
});
export type MicrosoftCalendarEvent = Infer<typeof eventObject>;

export const calendarObject = s.object({
  id: s.string(),
  name: nstr(),
  color: nstr(),
  isDefaultCalendar: s.boolean(),
  canEdit: s.boolean(),
  ownerAddress: nstr(),
  ownerName: nstr()
});
export type MicrosoftCalendar = Infer<typeof calendarObject>;

const pageLink = () => s.optional(s.string({ minLength: 1, description: "An @odata.nextLink from a previous page" }));
const top = () => s.optional(s.integer({ minimum: 1, maximum: 1000 }));

export const calendarsListInput = s.object({ nextLink: pageLink(), top: top() });
export const calendarsListOutput = s.object({ items: s.array(calendarObject), nextLink: nstr() });

export const calendarGetInput = s.object({ calendarId: calendarId() });
export const calendarGetOutput = calendarObject;

export const eventsListInput = s.object({
  calendarId: calendarId(),
  /** With both: the calendar view (occurrences expanded) in this window. Without: the calendar's events (series masters). */
  startDateTime: s.optional(s.string({ minLength: 1, description: "ISO 8601" })),
  endDateTime: s.optional(s.string({ minLength: 1, description: "ISO 8601" })),
  top: top(),
  nextLink: pageLink()
});
export const eventsListOutput = s.object({ items: s.array(eventObject), nextLink: nstr() });

export const eventsDeltaInput = s.object({
  calendarId: calendarId(),
  /** Required on the first round (Graph's calendarView delta needs a window); ignored when following a link. */
  startDateTime: s.optional(s.string({ minLength: 1 })),
  endDateTime: s.optional(s.string({ minLength: 1 })),
  /** The next page of the current round. */
  nextLink: pageLink(),
  /** The previous round's `deltaLink`: only changes since then. Expired → microsoftcalendar.GONE (start over). */
  deltaLink: s.optional(s.string({ minLength: 1 })),
  pageSize: s.optional(s.integer({ minimum: 1, maximum: 1000 }))
});
export const eventsDeltaOutput = s.object({
  items: s.array(eventObject),
  /** Ids Graph reports as removed (`@removed`) in this page. */
  removed: s.array(s.string()),
  nextLink: nstr(),
  deltaLink: nstr()
});

export const eventGetInput = s.object({ eventId: eventId() });
export const eventGetOutput = s.nullable(eventObject);

const attendeeIn = s.object({ address: s.string({ minLength: 3, maxLength: 320 }), name: s.optional(s.string({ maxLength: 256 })), type: s.optional(s.enum(["required", "optional", "resource"] as const)) });

export const eventCreateInput = s.object({
  calendarId: calendarId(),
  /**
   * The caller's stable reference for this event (e.g. its booking id). Graph's `transactionId` is derived from it, so
   * a retried create is deduplicated by Graph.
   */
  reference: s.string({ minLength: 1, maxLength: 255 }),
  subject: s.string({ minLength: 1, maxLength: 1024 }),
  body: s.optional(s.string({ maxLength: 32_768 })),
  bodyContentType: s.optional(s.enum(["text", "html"] as const)),
  location: s.optional(s.string({ maxLength: 1024 })),
  start: dateTimeTimeZone,
  end: dateTimeTimeZone,
  isAllDay: s.optional(s.boolean()),
  attendees: s.optional(s.array(attendeeIn, { maxItems: 500 })),
  recurrence: s.optional(recurrence)
});

export const eventUpdateInput = s.object({
  eventId: eventId(),
  subject: s.optional(s.string({ minLength: 1, maxLength: 1024 })),
  body: s.optional(s.string({ maxLength: 32_768 })),
  bodyContentType: s.optional(s.enum(["text", "html"] as const)),
  location: s.optional(s.string({ maxLength: 1024 })),
  start: s.optional(dateTimeTimeZone),
  end: s.optional(dateTimeTimeZone),
  isAllDay: s.optional(s.boolean()),
  attendees: s.optional(s.array(attendeeIn, { maxItems: 500 })),
  /** Optimistic concurrency: refused (CONFLICT) when the event changed since this etag. */
  ifMatch: s.optional(s.string({ minLength: 1 }))
});

export const eventDeleteInput = s.object({ eventId: eventId() });
export const eventDeleteOutput = s.object({ deleted: s.boolean(), alreadyDeleted: s.boolean() });

export const scheduleInput = s.object({
  /** SMTP addresses of people, rooms or resources (Graph: up to 20 per request is the documented practice; 100 max here). */
  schedules: s.array(s.string({ minLength: 3, maxLength: 320 }), { minItems: 1, maxItems: 100 }),
  startDateTime: s.string({ minLength: 1, description: "UTC, yyyy-mm-ddThh:mm:ss" }),
  endDateTime: s.string({ minLength: 1, description: "UTC, yyyy-mm-ddThh:mm:ss" }),
  intervalMinutes: s.optional(s.integer({ minimum: 5, maximum: 1440 }))
});
export const scheduleOutput = s.object({
  schedules: s.array(s.object({
    scheduleId: s.string(),
    availabilityView: nstr(),
    busy: s.array(s.object({ status: s.string(), start: s.string(), end: s.string() })),
    error: nstr()
  }))
});

export const subscriptionCreateInput = s.object({
  calendarId: calendarId(),
  /** HTTPS endpoint Graph posts change notifications to (validated by Graph at creation). */
  notificationUrl: s.string({ pattern: "^https://", minLength: 9 }),
  /** HTTPS endpoint for lifecycle notifications (reauthorizationRequired, subscriptionRemoved, missed). */
  lifecycleNotificationUrl: s.optional(s.string({ pattern: "^https://", minLength: 9 })),
  /** Echoed on every notification; see `clientState()`. At most 128 characters (Graph). */
  clientState: s.string({ minLength: 32, maxLength: 128 }),
  expirationDateTime: s.string({ minLength: 1, description: "ISO 8601; at most the Graph maximum for Outlook events" })
});
export const subscriptionObject = s.object({
  id: s.string(),
  resource: s.string(),
  expirationDateTime: s.string(),
  changeType: s.string()
});
export const subscriptionRenewInput = s.object({ subscriptionId: s.string({ minLength: 1 }), expirationDateTime: s.string({ minLength: 1 }) });
export const subscriptionDeleteInput = s.object({ subscriptionId: s.string({ minLength: 1 }) });
export const subscriptionDeleteOutput = s.object({ deleted: s.boolean(), alreadyDeleted: s.boolean() });

// ── Notifications ────────────────────────────────────────────────────────────────────────────────

export const notificationData = s.object({
  subscriptionId: s.string(),
  kind: s.enum(["change", "lifecycle"] as const),
  changeType: nstr(),
  lifecycleEvent: nstr(),
  resourceId: nstr(),
  subscriptionExpirationDateTime: nstr()
});
