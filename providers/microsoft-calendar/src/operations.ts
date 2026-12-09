/**
 * The Microsoft Calendar operations (Microsoft Graph v1.0, delegated permissions) as `appport.provider/2`
 * capabilities.
 *
 * Least privilege: each capability declares the delegated Graph permissions any one of which it needs
 * (`attributes.oauthScopes`), so a host refuses it before any request when the person (or their administrator)
 * consented to less. This package uses delegated permissions only: it acts as the signed-in person, never with
 * application permissions over every mailbox in a tenant.
 */
import { ProviderError, providerCapability, type ProviderCallContext, type ProviderCapability } from "@appport/core";
import type { Infer, Schema } from "@appport/schema";

import { calendarPath, graphRequest, seg, transactionIdFor, type GraphObject, type MicrosoftCalendarRuntime } from "./http.js";
import * as S from "./schemas.js";

/** Delegated Microsoft Graph permissions this provider can use, narrowest first. */
export const PERMISSIONS = {
  /** Calendars and free/busy, events without body, attendees or location. */
  readBasic: "Calendars.ReadBasic",
  /** Read events in the person's calendars. */
  read: "Calendars.Read",
  /** Read and write events in the person's calendars. */
  readWrite: "Calendars.ReadWrite",
  /** Required for a refresh token: without it the connection ends when the first access token expires. */
  offlineAccess: "offline_access"
} as const;

type Ctx = ProviderCallContext<MicrosoftCalendarRuntime>;

const str = (value: unknown): string | null => (typeof value === "string" ? value : null);

function invalid(message: string): ProviderError {
  return new ProviderError(message, { code: "INVALID_REQUEST", retryable: false, outcome: "failed" });
}

// ── Projections ──────────────────────────────────────────────────────────────────────────────────

function time(value: unknown): { dateTime: string; timeZone: string } {
  const t = (value ?? {}) as GraphObject;
  return { dateTime: String(t.dateTime ?? ""), timeZone: String(t.timeZone ?? "UTC") };
}

function recurrenceOf(value: unknown): S.MicrosoftCalendarEvent["recurrence"] {
  const r = value as GraphObject | null | undefined;
  if (!r?.pattern || !r?.range) return null;
  const p = r.pattern;
  const g = r.range;
  return {
    pattern: {
      type: String(p.type), interval: Number(p.interval ?? 1),
      ...(Array.isArray(p.daysOfWeek) && p.daysOfWeek.length ? { daysOfWeek: p.daysOfWeek.map(String) } : {}),
      ...(p.dayOfMonth ? { dayOfMonth: Number(p.dayOfMonth) } : {}),
      ...(p.month ? { month: Number(p.month) } : {}),
      ...(typeof p.index === "string" ? { index: p.index } : {}),
      ...(typeof p.firstDayOfWeek === "string" ? { firstDayOfWeek: p.firstDayOfWeek } : {})
    },
    range: {
      type: String(g.type), startDate: String(g.startDate),
      ...(typeof g.endDate === "string" && g.endDate !== "0001-01-01" ? { endDate: g.endDate } : {}),
      ...(g.numberOfOccurrences ? { numberOfOccurrences: Number(g.numberOfOccurrences) } : {}),
      ...(typeof g.recurrenceTimeZone === "string" ? { recurrenceTimeZone: g.recurrenceTimeZone } : {})
    }
  };
}

export function toEvent(o: GraphObject): S.MicrosoftCalendarEvent {
  return {
    id: String(o.id),
    subject: str(o.subject),
    body: str(o.body?.content),
    bodyContentType: str(o.body?.contentType),
    location: str(o.location?.displayName) || null,
    start: time(o.start),
    end: time(o.end),
    originalStartTimeZone: str(o.originalStartTimeZone),
    originalEndTimeZone: str(o.originalEndTimeZone),
    isAllDay: o.isAllDay === true,
    isCancelled: o.isCancelled === true,
    showAs: str(o.showAs),
    type: String(o.type ?? "singleInstance"),
    seriesMasterId: str(o.seriesMasterId),
    recurrence: recurrenceOf(o.recurrence),
    organizer: typeof o.organizer?.emailAddress?.address === "string" ? { address: o.organizer.emailAddress.address, name: str(o.organizer.emailAddress.name) } : null,
    attendees: Array.isArray(o.attendees)
      ? o.attendees.filter((a: GraphObject) => typeof a?.emailAddress?.address === "string").map((a: GraphObject) => ({
        address: a.emailAddress.address as string, name: str(a.emailAddress.name), type: String(a.type ?? "required"), response: str(a.status?.response)
      }))
      : [],
    webLink: str(o.webLink),
    createdDateTime: str(o.createdDateTime),
    lastModifiedDateTime: str(o.lastModifiedDateTime),
    changeKey: str(o.changeKey),
    etag: str(o["@odata.etag"]),
    iCalUId: str(o.iCalUId),
    transactionId: str(o.transactionId)
  };
}

export function toCalendar(o: GraphObject): S.MicrosoftCalendar {
  return {
    id: String(o.id), name: str(o.name), color: str(o.color), isDefaultCalendar: o.isDefaultCalendar === true, canEdit: o.canEdit === true,
    ownerAddress: str(o.owner?.address), ownerName: str(o.owner?.name)
  };
}

function eventBody(input: { subject?: string; body?: string; bodyContentType?: string; location?: string; start?: object; end?: object; isAllDay?: boolean; attendees?: readonly { address: string; name?: string; type?: string }[]; recurrence?: object }): GraphObject {
  const body: GraphObject = {};
  if (input.subject !== undefined) body.subject = input.subject;
  if (input.body !== undefined) body.body = { contentType: input.bodyContentType ?? "text", content: input.body };
  if (input.location !== undefined) body.location = { displayName: input.location };
  if (input.start !== undefined) body.start = input.start;
  if (input.end !== undefined) body.end = input.end;
  if (input.isAllDay !== undefined) body.isAllDay = input.isAllDay;
  if (input.recurrence !== undefined) body.recurrence = input.recurrence;
  if (input.attendees !== undefined) body.attendees = input.attendees.map((a) => ({ emailAddress: { address: a.address, ...(a.name ? { name: a.name } : {}) }, type: a.type ?? "required" }));
  return body;
}

function assertAllDay(input: { isAllDay?: boolean; start?: { dateTime: string }; end?: { dateTime: string } }): void {
  if (!input.isAllDay) return;
  // Graph: an all-day event starts and ends at midnight.
  for (const field of ["start", "end"] as const) {
    const value = input[field]?.dateTime;
    if (value !== undefined && !/T00:00(:00(\.0+)?)?$/.test(value)) throw invalid(`${field} of an all-day event must be at midnight`);
  }
}

// ── Capability builder ───────────────────────────────────────────────────────────────────────────

function op<I extends Schema, O extends Schema>(options: {
  name: string;
  description: string;
  input: I;
  output: O;
  effect: "consequential" | "observation";
  permission: "microsoftcalendar.read" | "microsoftcalendar.write";
  authority: string;
  scopes: readonly string[];
  idempotency?: true;
  unverifiable?: string;
  handler: (input: Infer<I>, context: Ctx) => Promise<Infer<O>>;
}): ProviderCapability<MicrosoftCalendarRuntime> {
  return providerCapability<MicrosoftCalendarRuntime, Infer<I>, Infer<O>>({
    name: options.name,
    version: 1,
    description: options.description,
    input: options.input as never,
    output: options.output as never,
    effect: options.effect,
    authorization: [options.permission],
    authority: options.authority,
    attributes: { oauthScopes: [...options.scopes] },
    ...(options.idempotency ? { idempotency: { required: true } } : {}),
    ...(options.unverifiable ? { unverifiable: options.unverifiable } : {}),
    handler: options.handler
  });
}

const BASIC = [PERMISSIONS.readBasic, PERMISSIONS.read, PERMISSIONS.readWrite];
const READ = [PERMISSIONS.read, PERMISSIONS.readWrite];
const WRITE = [PERMISSIONS.readWrite];

export const calendarsList = op({
  name: "microsoftcalendar.calendars.list",
  description: "List the calendars the person can access (their own and shared with them).",
  input: S.calendarsListInput,
  output: S.calendarsListOutput,
  effect: "observation",
  permission: "microsoftcalendar.read",
  authority: "microsoftcalendar.calendars.read",
  scopes: BASIC,
  async handler(input, context) {
    const { body } = await graphRequest(context.connection!, context.provider.runtime, input.nextLink
      ? { method: "GET", path: input.nextLink, consequential: false }
      : { method: "GET", path: "/me/calendars", query: { $top: input.top }, consequential: false });
    return { items: (body?.value ?? []).map(toCalendar), nextLink: str(body?.["@odata.nextLink"]) };
  }
});

export const calendarsGet = op({
  name: "microsoftcalendar.calendars.get",
  description: 'One calendar by id, or the default calendar with calendarId "default".',
  input: S.calendarGetInput,
  output: S.calendarGetOutput,
  effect: "observation",
  permission: "microsoftcalendar.read",
  authority: "microsoftcalendar.calendars.read",
  scopes: BASIC,
  async handler(input, context) {
    const { body } = await graphRequest(context.connection!, context.provider.runtime, { method: "GET", path: calendarPath(input.calendarId), consequential: false });
    return toCalendar(body ?? {});
  }
});

export const eventsList = op({
  name: "microsoftcalendar.events.list",
  description: "List a calendar's events: with startDateTime and endDateTime, its calendar view (recurring occurrences expanded) in that window; without, its events. Paged by nextLink.",
  input: S.eventsListInput,
  output: S.eventsListOutput,
  effect: "observation",
  permission: "microsoftcalendar.read",
  authority: "microsoftcalendar.events.read",
  scopes: READ,
  async handler(input, context) {
    if ((input.startDateTime === undefined) !== (input.endDateTime === undefined)) throw invalid("startDateTime and endDateTime go together");
    const runtime = context.provider.runtime;
    const request = input.nextLink
      ? { method: "GET" as const, path: input.nextLink, consequential: false }
      : input.startDateTime
        ? { method: "GET" as const, path: `${calendarPath(input.calendarId)}/calendarView`, query: { startDateTime: input.startDateTime, endDateTime: input.endDateTime, $top: input.top }, consequential: false }
        : { method: "GET" as const, path: `${calendarPath(input.calendarId)}/events`, query: { $top: input.top }, consequential: false };
    const { body } = await graphRequest(context.connection!, runtime, request);
    return { items: (body?.value ?? []).map(toEvent), nextLink: str(body?.["@odata.nextLink"]) };
  }
});

export const eventsDelta = op({
  name: "microsoftcalendar.events.delta",
  description: "Incremental sync of a calendar view: the first round (a window) answers every event page by page, then a deltaLink; a later round with that deltaLink answers only changes, removals included. An expired deltaLink is microsoftcalendar.GONE: start a new round.",
  input: S.eventsDeltaInput,
  output: S.eventsDeltaOutput,
  effect: "observation",
  permission: "microsoftcalendar.read",
  authority: "microsoftcalendar.events.read",
  scopes: READ,
  async handler(input, context) {
    const link = input.nextLink ?? input.deltaLink;
    if (!link && (!input.startDateTime || !input.endDateTime)) throw invalid("A first delta round needs startDateTime and endDateTime");
    const prefer = input.pageSize ? [`odata.maxpagesize=${input.pageSize}`] : [];
    const { body } = await graphRequest(context.connection!, context.provider.runtime, link
      ? { method: "GET", path: link, prefer, consequential: false }
      : { method: "GET", path: `${calendarPath(input.calendarId)}/calendarView/delta`, query: { startDateTime: input.startDateTime, endDateTime: input.endDateTime }, prefer, consequential: false });
    const values: GraphObject[] = body?.value ?? [];
    return {
      items: values.filter((v) => !v["@removed"]).map(toEvent),
      removed: values.filter((v) => v["@removed"]).map((v) => String(v.id)),
      nextLink: str(body?.["@odata.nextLink"]),
      deltaLink: str(body?.["@odata.deltaLink"])
    };
  }
});

export const eventsGet = op({
  name: "microsoftcalendar.events.get",
  description: "Read one event. Null when it does not exist.",
  input: S.eventGetInput,
  output: S.eventGetOutput,
  effect: "observation",
  permission: "microsoftcalendar.read",
  authority: "microsoftcalendar.events.read",
  scopes: READ,
  async handler(input, context) {
    const { status, body } = await graphRequest(context.connection!, context.provider.runtime, { method: "GET", path: `/me/events/${seg(input.eventId)}`, consequential: false }, [404]);
    return status === 404 || !body ? null : toEvent(body);
  }
});

export const eventsCreate = op({
  name: "microsoftcalendar.events.create",
  description: "Create an event in a calendar. Graph's transactionId is derived from `reference`, so a retried create (any idempotency key) is deduplicated by Graph.",
  input: S.eventCreateInput,
  output: S.eventObject,
  effect: "consequential",
  permission: "microsoftcalendar.write",
  authority: "microsoftcalendar.events.write",
  scopes: WRITE,
  idempotency: true,
  unverifiable: "Graph offers no documented lookup by transactionId; re-send the create with the same reference (Graph deduplicates by transactionId), or find the event through events.delta",
  async handler(input, context) {
    assertAllDay(input);
    const transactionId = transactionIdFor(input.calendarId, input.reference);
    await context.effect.begin({ calendarId: input.calendarId, transactionId });
    const { body } = await graphRequest(context.connection!, context.provider.runtime, {
      method: "POST", path: `${calendarPath(input.calendarId)}/events`, body: { ...eventBody(input), transactionId }, consequential: true
    });
    return toEvent(body ?? {});
  }
});

export const eventsUpdate = op({
  name: "microsoftcalendar.events.update",
  description: "Change fields of an event (PATCH). With `ifMatch` (an etag) the change is refused when the event changed since.",
  input: S.eventUpdateInput,
  output: S.eventObject,
  effect: "consequential",
  permission: "microsoftcalendar.write",
  authority: "microsoftcalendar.events.write",
  scopes: WRITE,
  idempotency: true,
  unverifiable: "A later edit can change the same fields, so reading the event cannot prove this patch applied; re-sending the same patch is harmless",
  async handler(input, context) {
    assertAllDay(input);
    const body = eventBody(input);
    if (!Object.keys(body).length) throw invalid("Nothing to update");
    await context.effect.begin({ eventId: input.eventId });
    const answer = await graphRequest(context.connection!, context.provider.runtime, {
      method: "PATCH", path: `/me/events/${seg(input.eventId)}`, body, ...(input.ifMatch ? { headers: { "if-match": input.ifMatch } } : {}), consequential: true
    });
    return toEvent(answer.body ?? {});
  }
});

export const eventsDelete = op({
  name: "microsoftcalendar.events.delete",
  description: "Delete an event. Idempotent: an event already gone answers { deleted: true, alreadyDeleted: true }.",
  input: S.eventDeleteInput,
  output: S.eventDeleteOutput,
  effect: "consequential",
  permission: "microsoftcalendar.write",
  authority: "microsoftcalendar.events.write",
  scopes: WRITE,
  idempotency: true,
  unverifiable: "Re-issue the delete: it is idempotent, and an event already gone answers alreadyDeleted",
  async handler(input, context) {
    await context.effect.begin({ eventId: input.eventId });
    const { status } = await graphRequest(context.connection!, context.provider.runtime, { method: "DELETE", path: `/me/events/${seg(input.eventId)}`, consequential: true }, [404]);
    return { deleted: true, alreadyDeleted: status === 404 };
  }
});

export const scheduleGet = op({
  name: "microsoftcalendar.schedule.get",
  description: "Free/busy of people, rooms or resources in a UTC window (Graph getSchedule). What each schedule shows depends on its owner's sharing; an inaccessible one answers an error.",
  input: S.scheduleInput,
  output: S.scheduleOutput,
  effect: "observation",
  permission: "microsoftcalendar.read",
  authority: "microsoftcalendar.freebusy.read",
  scopes: BASIC,
  async handler(input, context) {
    const { body } = await graphRequest(context.connection!, context.provider.runtime, {
      method: "POST", path: "/me/calendar/getSchedule",
      body: { schedules: input.schedules, startTime: { dateTime: input.startDateTime, timeZone: "UTC" }, endTime: { dateTime: input.endDateTime, timeZone: "UTC" }, availabilityViewInterval: input.intervalMinutes ?? 30 },
      consequential: false
    });
    return {
      schedules: (body?.value ?? []).map((v: GraphObject) => ({
        scheduleId: String(v.scheduleId ?? ""),
        availabilityView: str(v.availabilityView),
        busy: (v.scheduleItems ?? []).filter((i: GraphObject) => i?.start?.dateTime && i?.end?.dateTime).map((i: GraphObject) => ({ status: String(i.status ?? "busy"), start: String(i.start.dateTime), end: String(i.end.dateTime) })),
        error: v.error ? String(v.error.responseCode ?? v.error.message ?? "error").slice(0, 128) : null
      }))
    };
  }
});

export const subscriptionsCreate = op({
  name: "microsoftcalendar.subscriptions.create",
  description: "Subscribe to changes of a calendar's events (Graph change notifications). Graph validates notificationUrl before answering: the endpoint must echo the validation token.",
  input: S.subscriptionCreateInput,
  output: S.subscriptionObject,
  effect: "consequential",
  permission: "microsoftcalendar.read",
  authority: "microsoftcalendar.subscriptions.manage",
  scopes: READ,
  idempotency: true,
  unverifiable: "The subscription id is known only from the answer; an orphan from a lost answer expires on its own",
  async handler(input, context) {
    const resource = input.calendarId === "default" ? "me/events" : `me/calendars/${input.calendarId}/events`;
    await context.effect.begin({ calendarId: input.calendarId, resource });
    const { body } = await graphRequest(context.connection!, context.provider.runtime, {
      method: "POST", path: "/subscriptions",
      body: { changeType: "created,updated,deleted", notificationUrl: input.notificationUrl, ...(input.lifecycleNotificationUrl ? { lifecycleNotificationUrl: input.lifecycleNotificationUrl } : {}), resource, expirationDateTime: input.expirationDateTime, clientState: input.clientState },
      consequential: true
    });
    return { id: String(body?.id), resource: String(body?.resource ?? resource), expirationDateTime: String(body?.expirationDateTime), changeType: String(body?.changeType ?? "") };
  }
});

export const subscriptionsRenew = op({
  name: "microsoftcalendar.subscriptions.renew",
  description: "Extend a subscription's expiration (also answers a reauthorizationRequired lifecycle notification).",
  input: S.subscriptionRenewInput,
  output: S.subscriptionObject,
  effect: "consequential",
  permission: "microsoftcalendar.read",
  authority: "microsoftcalendar.subscriptions.manage",
  scopes: READ,
  idempotency: true,
  unverifiable: "Re-sending the same renewal is harmless",
  async handler(input, context) {
    await context.effect.begin({ subscriptionId: input.subscriptionId });
    const { body } = await graphRequest(context.connection!, context.provider.runtime, { method: "PATCH", path: `/subscriptions/${seg(input.subscriptionId)}`, body: { expirationDateTime: input.expirationDateTime }, consequential: true });
    return { id: String(body?.id ?? input.subscriptionId), resource: String(body?.resource ?? ""), expirationDateTime: String(body?.expirationDateTime ?? input.expirationDateTime), changeType: String(body?.changeType ?? "") };
  }
});

export const subscriptionsDelete = op({
  name: "microsoftcalendar.subscriptions.delete",
  description: "Delete a subscription. Idempotent.",
  input: S.subscriptionDeleteInput,
  output: S.subscriptionDeleteOutput,
  effect: "consequential",
  permission: "microsoftcalendar.read",
  authority: "microsoftcalendar.subscriptions.manage",
  scopes: READ,
  idempotency: true,
  unverifiable: "Re-issue the delete: it is idempotent",
  async handler(input, context) {
    await context.effect.begin({ subscriptionId: input.subscriptionId });
    const { status } = await graphRequest(context.connection!, context.provider.runtime, { method: "DELETE", path: `/subscriptions/${seg(input.subscriptionId)}`, consequential: true }, [404]);
    return { deleted: true, alreadyDeleted: status === 404 };
  }
});

export const capabilities = [calendarsList, calendarsGet, eventsList, eventsDelta, eventsGet, eventsCreate, eventsUpdate, eventsDelete, scheduleGet, subscriptionsCreate, subscriptionsRenew, subscriptionsDelete];
