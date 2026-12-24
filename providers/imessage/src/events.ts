/** The provider's events as the application's own, so that anyone who may can find them in its manifest and subscribe. */
import { defineEvent, type AnyEvent, type EventLog } from "@appport/core";
import { ATTACHMENT_EVENT_TYPES, describeEvent, EVENT_TYPES, eventSchemaOf, PRESENCE_EVENT_TYPES, type EventType, type ImessageEvent, type PresenceEventType } from "./contract.js";

const declare = (types: ReadonlyArray<EventType | PresenceEventType>, permission = "imessage.receive"): readonly AnyEvent[] => types.map((type) => defineEvent({ name: `imessage.${type}`, version: 1, authorization: [permission], description: describeEvent(type), payload: eventSchemaOf(type) as never }));

/** To declare on the application: `createApplication({ events: [...imessageEvents] })`. They take `imessage.receive`. */
export const imessageEvents = declare(EVENT_TYPES);
/** And these with `imessageProvider({ storage })`. */
export const imessageAttachmentEvents = declare(ATTACHMENT_EVENT_TYPES);
/** Someone types, or stops. They take `imessage.presence.typing`, and are for whoever subscribes and is there: see `withoutPresence`. */
export const imessagePresenceEvents = declare(PRESENCE_EVENT_TYPES, "imessage.presence.typing");

export interface PublishedEvent { readonly name: string; readonly version: 1; readonly payload: ImessageEvent; readonly eventId: string }

export interface PublishOptions {
  /** One call of `imessage.events.read`, as the application's own consumer. */
  readonly read: (input: { cursor?: string; limit: number; waitMs: number }) => Promise<{ events: ImessageEvent[]; cursor: string }>;
  /** Publishes one event: `(event) => application.emit(event)`. It must have kept the event when it resolves. */
  readonly emit: (event: PublishedEvent) => Promise<unknown>;
  readonly signal: AbortSignal;
  /** The one tenant that the whole application, with everyone who may subscribe, belongs to. */
  readonly tenant?: string;
  readonly onError?: (error: unknown) => void;
  readonly retryMs?: number;
}

/**
 * Moves the provider's events to the application's own until aborted. An event is released only after `emit` resolved
 * for it: a crash in between publishes it again, under the same id. An application's events are the same for everyone who
 * may subscribe to them. So it is for accounts of no tenant, or of the `tenant` that the application says is its only
 * one; an event of another is reported, and nothing is released.
 */
export async function publishImessageEvents({ read, emit, signal, tenant, onError, retryMs = 1_000 }: PublishOptions): Promise<void> {
  let cursor: string | undefined;
  await until(signal, retryMs, onError, async (whileRunning) => {
    const page = await whileRunning(read({ ...(cursor !== undefined ? { cursor } : {}), limit: 100, waitMs: 20_000 }));
    for (const event of page?.events ?? []) {
      belongs(event, tenant, "imessage.events.read");
      await emit(published(event));
    }
    cursor = page?.cursor ?? cursor;
  });
}

const published = (event: ImessageEvent): PublishedEvent => ({ name: `imessage.${event.type}`, version: 1, payload: event, eventId: event.id });
function belongs(event: ImessageEvent, tenant: string | undefined, instead: string): void {
  if (event.tenant !== tenant) throw new Error(`account ${event.account} belongs to ${event.tenant === undefined ? "no" : "another"} tenant; read its events with ${instead}`);
}

/** Does it over and over, and after a failure a little later, until aborted. What it waits for then is let go. */
async function until(signal: AbortSignal, retryMs: number, onError: ((error: unknown) => void) | undefined, once: (whileRunning: <T>(what: Promise<T>) => Promise<T | null>) => Promise<void>): Promise<void> {
  const aborted = new Promise<null>((resolve) => signal.addEventListener("abort", () => resolve(null), { once: true }));
  while (!signal.aborted) {
    try {
      await once((what) => { what.catch(() => undefined); return Promise.race([what, aborted]); });
    } catch (error) {
      if (signal.aborted) return;
      onError?.(error);
      await Promise.race([new Promise((resolve) => setTimeout(resolve, retryMs)), aborted]);
    }
  }
}

export interface PublishPresenceOptions extends Omit<PublishOptions, "read"> {
  readonly account: string;
  /** One call of `imessage.presence.typing`, with the permission of that name. */
  readonly read: (input: { account: string; cursor?: string; waitMs: number }) => Promise<{ events: ImessageEvent[]; cursor: string }>;
}
/**
 * Tells whoever subscribes that someone types to an account, until aborted. Once: what could not be emitted has passed,
 * and is not emitted later. The application's event log, if it has one, is to be `withoutPresence`.
 */
export async function publishImessagePresence({ account, read, emit, signal, tenant, onError, retryMs = 5_000 }: PublishPresenceOptions): Promise<void> {
  let cursor: string | undefined;
  await until(signal, retryMs, onError, async (whileRunning) => {
    const page = await whileRunning(read({ account, ...(cursor !== undefined ? { cursor } : {}), waitMs: 20_000 }));
    cursor = page?.cursor ?? cursor;
    for (const event of page?.events ?? []) {
      belongs(event, tenant, "imessage.presence.typing");
      await emit(published(event));
    }
  });
}

/** The same log, but for who types: a subscriber hears of it when it happens, and nobody reads of it afterwards. */
export const withoutPresence = (log: EventLog): EventLog => ({
  append: (event) => (imessagePresenceEvents.some((e) => e.name === event.event.name) ? undefined : log.append(event)),
  read: (cursor, limit) => log.read(cursor, limit),
  latest: () => log.latest()
});
