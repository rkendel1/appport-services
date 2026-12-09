/**
 * The contract between the integration host's sync engine and a provider package's calendar sync adapter, and the
 * normalized calendar event both sides speak.
 *
 * Why this exists (and nothing larger): Google Calendar and Microsoft Graph differ in almost every mechanism (sync
 * token vs delta link, channel vs subscription, header token vs clientState, re-watch vs renew), but the lifecycle is
 * the same: subscribe, receive hints, read changes since a cursor, start over when the cursor expires, renew before
 * expiry, reconcile on a timer because notifications can be lost. The host runs that lifecycle once; an adapter says
 * how its provider's own capabilities express each step. Every provider call still goes through the gateway and
 * AuthBoundry like any other call. Adapters are plain data and pure functions: they hold no state, no credential and
 * no secret (a signing function is passed in for the one step that needs it).
 *
 * Provider packages implement this shape structurally; they do not import Services.
 */
import { s, toSchema } from '@appport/schema';

/** A provider capability call the host performs on the adapter's behalf. */
export interface ProviderCallSpec {
  readonly capability: string;
  readonly input: Record<string, unknown>;
  /** Required for consequential capabilities; the host passes it as the call's idempotency key. */
  readonly idempotencyKey?: string;
}

export interface ChangesRequest {
  readonly calendarId: string;
  /** The cursor from the last completed round; absent for a full round. */
  readonly cursor?: string;
  /** The next page of the current round. */
  readonly page?: string;
  /** The subscription's sync window (providers that need one: Graph's calendarView delta). ISO 8601. */
  readonly window: { readonly start: string; readonly end: string };
}

export interface ChangesPage {
  readonly events: readonly CalendarEventDraft[];
  /** More pages in this round. */
  readonly page?: string;
  /** The round is complete: the cursor for the next one. */
  readonly cursor?: string;
}

export interface SubscribeRequest {
  readonly calendarId: string;
  /** The inbound endpoint the provider posts to. */
  readonly address: string;
  readonly ttlSeconds: number;
  /** When the subscription should end (host clock + ttlSeconds), ISO 8601. */
  readonly expiresAt: string;
  /** A key unique to this subscribe attempt (idempotency and derived ids). */
  readonly key: string;
  /** base64url(HMAC-SHA256(inbound signing secret, message)): the host computes it; the adapter never sees the secret. */
  readonly sign: (message: string) => string;
  /** A fresh random value the adapter may use (e.g. a clientState nonce). */
  readonly nonce: string;
}

export interface SubscriptionHandle {
  readonly externalId: string;
  readonly resourceId?: string;
  readonly expiresAt: string;
}

export type NotificationSignal = 'changed' | 'sync' | 'missed' | 'reauthorization_required' | 'removed';

export interface CalendarSyncAdapter {
  readonly kind: 'calendar';
  readonly provider: string;
  /** The longest lifetime the provider grants a subscription, in seconds. */
  readonly maxSubscriptionSeconds: number;
  /** The error code a changes call fails with when its cursor expired (the host then runs a full round). */
  readonly cursorExpiredCode: string;
  changes(request: ChangesRequest): ProviderCallSpec;
  readChanges(output: unknown, calendarId: string): ChangesPage;
  /** The call that opens a subscription, and the secret-bound token the provider will echo on every notification. */
  subscribe(request: SubscribeRequest): ProviderCallSpec & { readonly clientState: string };
  readSubscription(output: unknown, request: SubscribeRequest): SubscriptionHandle;
  /** Extends a subscription in place. Absent: the host subscribes anew and then unsubscribes the old one. */
  renew?(handle: SubscriptionHandle, expiresAt: string, key: string): ProviderCallSpec;
  readRenewal?(output: unknown, handle: SubscriptionHandle): SubscriptionHandle;
  unsubscribe(handle: SubscriptionHandle, key: string): ProviderCallSpec;
  /** The subscriptions a verified inbound event concerns, and what happened to each. */
  notifications(event: { readonly id: string; readonly type: string; readonly payload: unknown }): readonly { readonly externalId: string; readonly signal: NotificationSignal; readonly clientState?: string }[];
  /** A provider validation handshake on the inbound endpoint (Graph's `validationToken`); null when not one. */
  handshake?(query: URLSearchParams): { readonly status: number; readonly contentType: string; readonly body: string } | null;
}

// ── The normalized calendar event ────────────────────────────────────────────────────────────────

export const CALENDAR_EVENT_SCHEMA_ID = 'appport.calendar.event/1';

/**
 * A time: an all-day `date`, or an `instant` (UTC, ISO 8601 with Z) with the zone the event was written in. Zone names
 * are the provider's: IANA for Google, IANA or Windows for Microsoft (e.g. "Pacific Standard Time"); not translated.
 */
export type CalendarTime =
  | { readonly kind: 'date'; readonly date: string }
  | { readonly kind: 'instant'; readonly instant: string; readonly timeZone: string | null };

export type AttendeeResponse = 'accepted' | 'declined' | 'tentative' | 'needsAction' | 'none';

/**
 * What an adapter produces for one changed event. The host adds `provider`, `connectionId` and `schema`.
 *
 * Recurrence is carried in the provider's own format (`rrule` lines for Google, Graph's pattern/range for Microsoft):
 * the two are not losslessly convertible, and a wrong conversion would be worse than none.
 */
export interface CalendarEventDraft {
  readonly calendarId: string;
  readonly externalId: string;
  /** True when the provider reports the event deleted or cancelled; then only ids and `version` are meaningful. */
  readonly removed: boolean;
  /** The provider's change marker (etag / changeKey). Two drafts with the same id and version are the same state. */
  readonly version: string;
  readonly iCalUid: string | null;
  readonly status: 'confirmed' | 'tentative' | 'cancelled';
  readonly title: string | null;
  readonly description: string | null;
  readonly descriptionType: 'text' | 'html' | null;
  readonly location: string | null;
  readonly organizer: { readonly email: string; readonly name: string | null } | null;
  readonly attendees: readonly { readonly email: string; readonly name: string | null; readonly response: AttendeeResponse; readonly optional: boolean; readonly resource: boolean }[];
  readonly start: CalendarTime | null;
  readonly end: CalendarTime | null;
  readonly allDay: boolean;
  readonly instanceKind: 'single' | 'series' | 'occurrence' | 'exception';
  /** The recurring series an occurrence or exception belongs to. */
  readonly seriesId: string | null;
  readonly recurrence: { readonly format: 'rrule'; readonly rules: readonly string[] } | { readonly format: 'graph'; readonly pattern: Record<string, unknown>; readonly range: Record<string, unknown> } | null;
  readonly updatedAt: string | null;
  readonly link: string | null;
  /**
   * The provider package's own typed projection of the event (its declared output schema), kept so nothing the model
   * does not normalize is lost. Not authoritative: the normalized fields are the contract; this is for inspection and
   * provider-specific use. Null on removals. It is the package's projection, not the provider's raw JSON.
   */
  readonly source: Readonly<Record<string, unknown>> | null;
}

export interface CalendarEvent extends CalendarEventDraft {
  readonly schema: typeof CALENDAR_EVENT_SCHEMA_ID;
  readonly provider: string;
  readonly connectionId: string;
}

const nstr = () => s.nullable(s.string());
const time = s.nullable(s.union([
  s.object({ kind: s.literal('date'), date: s.string({ pattern: '^\\d{4}-\\d{2}-\\d{2}$' }) }),
  s.object({ kind: s.literal('instant'), instant: s.string({ pattern: '^\\d{4}-\\d{2}-\\d{2}T\\d{2}:\\d{2}:\\d{2}(\\.\\d+)?Z$' }), timeZone: nstr() }),
]));

/** The draft schema the host validates every adapter output against before it is recorded. */
export const calendarEventDraftSchema = toSchema(s.object({
  calendarId: s.string({ minLength: 1 }),
  externalId: s.string({ minLength: 1 }),
  removed: s.boolean(),
  version: s.string({ minLength: 1, maxLength: 512 }),
  iCalUid: nstr(),
  status: s.enum(['confirmed', 'tentative', 'cancelled'] as const),
  title: nstr(),
  description: nstr(),
  descriptionType: s.nullable(s.enum(['text', 'html'] as const)),
  location: nstr(),
  organizer: s.nullable(s.object({ email: s.string(), name: nstr() })),
  attendees: s.array(s.object({ email: s.string(), name: nstr(), response: s.enum(['accepted', 'declined', 'tentative', 'needsAction', 'none'] as const), optional: s.boolean(), resource: s.boolean() })),
  start: time,
  end: time,
  allDay: s.boolean(),
  instanceKind: s.enum(['single', 'series', 'occurrence', 'exception'] as const),
  seriesId: nstr(),
  recurrence: s.nullable(s.union([
    s.object({ format: s.literal('rrule'), rules: s.array(s.string()) }),
    s.object({ format: s.literal('graph'), pattern: s.record(s.unknown()), range: s.record(s.unknown()) }),
  ])),
  updatedAt: nstr(),
  link: nstr(),
  source: s.nullable(s.record(s.unknown())),
}));
