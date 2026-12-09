/**
 * The Google Calendar operations as `appport.provider/2` capabilities.
 *
 * Least privilege: each capability declares the OAuth scopes any one of which it needs (`attributes.oauthScopes`),
 * so a host refuses it before any request when the person granted less (Google's consent screen lets a person
 * untick scopes). Consequential operations require an idempotency key from the caller and call `effect.begin()`
 * immediately before their request.
 *
 * Google has no idempotency header. Creates are made idempotent with Google's own mechanism instead: the event id is
 * derived from the caller's `reference` (Google accepts client-chosen ids and refuses a duplicate with 409), so a
 * retry cannot create a second event, and an unknown outcome is verified by reading that id.
 */
import { type StateVerification } from "@appport/protocol";
import { providerCapability, type ProviderCallContext, type ProviderCapability } from "@appport/core";
import type { Infer, Schema } from "@appport/schema";

import { channelIdFor, eventIdFor, googleRequest, seg, type GoogleCalendarRuntime, type GoogleObject } from "./http.js";
import * as S from "./schemas.js";

export const SCOPES = {
  /** Read calendars, events and free/busy. */
  readonly: "https://www.googleapis.com/auth/calendar.readonly",
  /** Read and write events (not calendars themselves). */
  events: "https://www.googleapis.com/auth/calendar.events"
} as const;

type Ctx = ProviderCallContext<GoogleCalendarRuntime>;

// ── Projections: Google resources onto the declared output shapes ───────────────────────────────

const str = (value: unknown): string | null => (typeof value === "string" ? value : null);

function time(value: unknown): S.GoogleCalendarEvent["start"] {
  const t = (value ?? {}) as GoogleObject;
  return { dateTime: str(t.dateTime), date: str(t.date), timeZone: str(t.timeZone) };
}

export function toEvent(o: GoogleObject): S.GoogleCalendarEvent {
  return {
    id: String(o.id),
    status: String(o.status ?? "confirmed"),
    summary: str(o.summary),
    description: str(o.description),
    location: str(o.location),
    start: time(o.start),
    end: time(o.end),
    htmlLink: str(o.htmlLink),
    created: str(o.created),
    updated: str(o.updated),
    etag: str(o.etag),
    organizerEmail: str(o.organizer?.email),
    recurringEventId: str(o.recurringEventId),
    recurrence: Array.isArray(o.recurrence) ? o.recurrence.filter((line: unknown) => typeof line === "string") : null,
    iCalUID: str(o.iCalUID),
    attendees: Array.isArray(o.attendees)
      ? o.attendees.filter((a: GoogleObject) => typeof a?.email === "string").map((a: GoogleObject) => ({ email: a.email as string, displayName: str(a.displayName), responseStatus: str(a.responseStatus), optional: a.optional === true, resource: a.resource === true }))
      : []
  };
}

export function toCalendar(o: GoogleObject): S.GoogleCalendar {
  return { id: String(o.id), summary: str(o.summary), description: str(o.description), timeZone: str(o.timeZone), primary: o.primary === true, accessRole: String(o.accessRole ?? "reader") };
}

function eventBody(input: { summary?: string; description?: string; location?: string; start?: object; end?: object; attendees?: readonly { email: string; optional?: boolean }[]; recurrence?: readonly string[] }): GoogleObject {
  const body: GoogleObject = {};
  for (const key of ["summary", "description", "location", "start", "end", "attendees", "recurrence"] as const) if (input[key] !== undefined) body[key] = input[key];
  return body;
}

function assertTime(value: { dateTime?: string; date?: string } | undefined, field: string): void {
  if (value && (value.dateTime === undefined) === (value.date === undefined)) {
    throw Object.assign(new Error(`${field} needs exactly one of dateTime or date`), { name: "ValidationError" });
  }
}

// ── Capability builder ───────────────────────────────────────────────────────────────────────────

function op<I extends Schema, O extends Schema>(options: {
  name: string;
  description: string;
  input: I;
  output: O;
  effect: "consequential" | "observation";
  permission: "googlecalendar.read" | "googlecalendar.write";
  authority: string;
  scopes: readonly string[];
  idempotency?: { required: boolean };
  integration?: { verify: StateVerification[] };
  unverifiable?: string;
  handler: (input: Infer<I>, context: Ctx) => Promise<Infer<O>>;
}): ProviderCapability<GoogleCalendarRuntime> {
  return providerCapability<GoogleCalendarRuntime, Infer<I>, Infer<O>>({
    name: options.name,
    version: 1,
    description: options.description,
    input: options.input as never,
    output: options.output as never,
    effect: options.effect,
    authorization: [options.permission],
    authority: options.authority,
    attributes: { oauthScopes: [...options.scopes] },
    ...(options.idempotency ? { idempotency: options.idempotency } : {}),
    ...(options.integration ? { integration: { ...options.integration, authority: options.authority } } : {}),
    ...(options.unverifiable ? { unverifiable: options.unverifiable } : {}),
    handler: options.handler
  });
}

const READ = [SCOPES.readonly, SCOPES.events];
const WRITE = [SCOPES.events];
const KEY = { required: true } as const;

export const calendarsList = op({
  name: "googlecalendar.calendars.list",
  description: "List the calendars on the connected account's calendar list.",
  input: S.calendarsListInput,
  output: S.calendarsListOutput,
  effect: "observation",
  permission: "googlecalendar.read",
  authority: "googlecalendar.calendars.read",
  scopes: [SCOPES.readonly],
  async handler(input, context) {
    const { body } = await googleRequest(context.connection!, context.provider.runtime, { method: "GET", path: "/users/me/calendarList", query: { pageToken: input.pageToken, maxResults: input.maxResults }, consequential: false });
    return { items: (body?.items ?? []).map(toCalendar), nextPageToken: str(body?.nextPageToken) };
  }
});

export const eventsList = op({
  name: "googlecalendar.events.list",
  description: "List events of a calendar, by time window or text, or the changes since a sync token (incremental sync). An expired sync token is refused with googlecalendar.GONE: list again without one (full sync).",
  input: S.eventsListInput,
  output: S.eventsListOutput,
  effect: "observation",
  permission: "googlecalendar.read",
  authority: "googlecalendar.events.read",
  scopes: READ,
  async handler(input, context) {
    // Google refuses most filters together with a sync token; the provider does not silently drop them.
    if (input.syncToken && (input.timeMin || input.timeMax || input.q || input.orderBy)) {
      throw Object.assign(new Error("syncToken cannot be combined with timeMin, timeMax, q or orderBy"), { name: "ValidationError" });
    }
    const { body } = await googleRequest(context.connection!, context.provider.runtime, {
      method: "GET",
      path: `/calendars/${seg(input.calendarId)}/events`,
      query: { timeMin: input.timeMin, timeMax: input.timeMax, q: input.q, singleEvents: input.singleEvents, orderBy: input.orderBy, pageToken: input.pageToken, maxResults: input.maxResults, syncToken: input.syncToken, showDeleted: input.showDeleted },
      consequential: false
    });
    return { items: (body?.items ?? []).map(toEvent), nextPageToken: str(body?.nextPageToken), nextSyncToken: str(body?.nextSyncToken) };
  }
});

export const eventsGet = op({
  name: "googlecalendar.events.get",
  description: "Read one event by id, or by the reference it was created with. Null when it does not exist.",
  input: S.eventGetInput,
  output: S.eventGetOutput,
  effect: "observation",
  permission: "googlecalendar.read",
  authority: "googlecalendar.events.read",
  scopes: READ,
  async handler(input, context) {
    const id = input.eventId ?? (input.reference ? eventIdFor(input.calendarId, input.reference) : undefined);
    if (!id) throw Object.assign(new Error("eventId or reference is required"), { name: "ValidationError" });
    const { status, body } = await googleRequest(context.connection!, context.provider.runtime, { method: "GET", path: `/calendars/${seg(input.calendarId)}/events/${seg(id)}`, consequential: false }, [404, 410]);
    return status === 404 || status === 410 || !body ? null : toEvent(body);
  }
});

export const eventsCreate = op({
  name: "googlecalendar.events.create",
  description: "Create an event. Its id is derived from `reference`, so a retry never creates a second event; an unknown outcome is verified by reading that id.",
  input: S.eventCreateInput,
  output: S.eventObject,
  effect: "consequential",
  permission: "googlecalendar.write",
  authority: "googlecalendar.events.write",
  scopes: WRITE,
  idempotency: KEY,
  integration: {
    verify: [{ id: "event-by-reference", kind: "state", via: { capability: "googlecalendar.events.get", version: 1, input: { calendarId: { $input: "/calendarId" }, reference: { $input: "/reference" } } }, expect: [{ at: "/id", exists: true }] }]
  },
  async handler(input, context) {
    assertTime(input.start, "start");
    assertTime(input.end, "end");
    const id = eventIdFor(input.calendarId, input.reference);
    const runtime = context.provider.runtime;
    await context.effect.begin({ calendarId: input.calendarId, eventId: id });
    const { status, body } = await googleRequest(context.connection!, runtime, {
      method: "POST",
      path: `/calendars/${seg(input.calendarId)}/events`,
      query: { sendUpdates: input.sendUpdates },
      body: { id, ...eventBody(input) },
      consequential: true
    }, [409]);
    if (status !== 409) return toEvent(body!);
    // 409: an event with this id exists: an earlier attempt of the same reference succeeded. Answer it.
    const existing = await googleRequest(context.connection!, runtime, { method: "GET", path: `/calendars/${seg(input.calendarId)}/events/${seg(id)}`, consequential: false });
    return toEvent(existing.body!);
  }
});

export const eventsUpdate = op({
  name: "googlecalendar.events.update",
  description: "Change fields of an event (patch). With `ifMatch` (an etag) the change is refused when the event changed since.",
  input: S.eventUpdateInput,
  output: S.eventObject,
  effect: "consequential",
  permission: "googlecalendar.write",
  authority: "googlecalendar.events.write",
  scopes: WRITE,
  idempotency: KEY,
  unverifiable: "A later edit can change the same fields, so reading the event cannot prove this patch applied; re-sending the same patch is harmless",
  async handler(input, context) {
    assertTime(input.start, "start");
    assertTime(input.end, "end");
    const body = eventBody(input);
    if (!Object.keys(body).length) throw Object.assign(new Error("Nothing to update"), { name: "ValidationError" });
    await context.effect.begin({ calendarId: input.calendarId, eventId: input.eventId });
    const answer = await googleRequest(context.connection!, context.provider.runtime, {
      method: "PATCH",
      path: `/calendars/${seg(input.calendarId)}/events/${seg(input.eventId)}`,
      query: { sendUpdates: input.sendUpdates },
      body,
      ...(input.ifMatch ? { headers: { "if-match": input.ifMatch } } : {}),
      consequential: true
    });
    return toEvent(answer.body!);
  }
});

export const eventsDelete = op({
  name: "googlecalendar.events.delete",
  description: "Delete an event. Idempotent: an event that is already gone answers { deleted: true, alreadyDeleted: true }.",
  input: S.eventDeleteInput,
  output: S.eventDeleteOutput,
  effect: "consequential",
  permission: "googlecalendar.write",
  authority: "googlecalendar.events.write",
  scopes: WRITE,
  idempotency: KEY,
  unverifiable: "Re-issue the delete: it is idempotent, and an event already gone answers alreadyDeleted",
  async handler(input, context) {
    await context.effect.begin({ calendarId: input.calendarId, eventId: input.eventId });
    const { status } = await googleRequest(context.connection!, context.provider.runtime, {
      method: "DELETE", path: `/calendars/${seg(input.calendarId)}/events/${seg(input.eventId)}`, query: { sendUpdates: input.sendUpdates }, consequential: true
    }, [404, 410]);
    return { deleted: true, alreadyDeleted: status === 404 || status === 410 };
  }
});

export const freeBusyQuery = op({
  name: "googlecalendar.freebusy.query",
  description: "Busy intervals of up to 50 calendars in a time window (availability).",
  input: S.freeBusyInput,
  output: S.freeBusyOutput,
  effect: "observation",
  permission: "googlecalendar.read",
  authority: "googlecalendar.freebusy.read",
  scopes: [SCOPES.readonly],
  async handler(input, context) {
    const { body } = await googleRequest(context.connection!, context.provider.runtime, {
      method: "POST", path: "/freeBusy", body: { timeMin: input.timeMin, timeMax: input.timeMax, ...(input.timeZone ? { timeZone: input.timeZone } : {}), items: input.calendarIds.map((id) => ({ id })) }, consequential: false
    });
    const calendars = (body?.calendars ?? {}) as Record<string, GoogleObject>;
    return {
      calendars: input.calendarIds.map((calendarId) => {
        const entry = calendars[calendarId] ?? {};
        return {
          calendarId,
          busy: (entry.busy ?? []).filter((b: GoogleObject) => typeof b?.start === "string" && typeof b?.end === "string").map((b: GoogleObject) => ({ start: b.start as string, end: b.end as string })),
          errors: (entry.errors ?? []).map((e: GoogleObject) => String(e?.reason ?? "unknown"))
        };
      })
    };
  }
});

export const eventsWatch = op({
  name: "googlecalendar.events.watch",
  description: "Open a push channel: Google notifies `address` when the calendar's events change. Notifications carry no event data: on one, list with the last sync token.",
  input: S.watchInput,
  output: S.watchOutput,
  effect: "consequential",
  permission: "googlecalendar.write",
  authority: "googlecalendar.channels.manage",
  scopes: READ,
  idempotency: KEY,
  unverifiable: "Google offers no API to read a channel; stop it with googlecalendar.channels.stop and watch again",
  async handler(input, context) {
    const channelId = channelIdFor(input.calendarId, context.idempotencyKey!);
    await context.effect.begin({ calendarId: input.calendarId, channelId });
    const { body } = await googleRequest(context.connection!, context.provider.runtime, {
      method: "POST",
      path: `/calendars/${seg(input.calendarId)}/events/watch`,
      body: { id: channelId, type: "web_hook", address: input.address, token: input.channelToken, ...(input.ttlSeconds ? { params: { ttl: String(input.ttlSeconds) } } : {}) },
      consequential: true
    });
    const expiration = body?.expiration !== undefined ? new Date(Number(body.expiration)).toISOString() : null;
    return { channelId: String(body?.id ?? channelId), resourceId: String(body?.resourceId ?? ""), expiration };
  }
});

export const channelsStop = op({
  name: "googlecalendar.channels.stop",
  description: "Stop a push channel.",
  input: S.stopInput,
  output: S.stopOutput,
  effect: "consequential",
  permission: "googlecalendar.write",
  authority: "googlecalendar.channels.manage",
  scopes: READ,
  idempotency: KEY,
  unverifiable: "Google offers no API to read a channel; stopping an already stopped channel is harmless",
  async handler(input, context) {
    await context.effect.begin({ channelId: input.channelId });
    await googleRequest(context.connection!, context.provider.runtime, { method: "POST", path: "/channels/stop", body: { id: input.channelId, resourceId: input.resourceId }, consequential: true }, [404]);
    return { stopped: true };
  }
});

export const capabilities = [calendarsList, eventsList, eventsGet, eventsCreate, eventsUpdate, eventsDelete, freeBusyQuery, eventsWatch, channelsStop];
