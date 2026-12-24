/** The provider's events as the application's own, so that anyone who may can find them in its manifest and subscribe. */
import { defineEvent, type AnyEvent } from "@appport/core";
import { EVENT_DATA, EVENT_TYPES, eventSchemaOf, type ImessageEvent } from "./contract.js";

/** To declare on the application: `createApplication({ events: [...imessageEvents] })`. They take `imessage.receive`. */
export const imessageEvents: readonly AnyEvent[] = EVENT_TYPES.map((type) => defineEvent({ name: `imessage.${type}`, version: 1, authorization: ["imessage.receive"], description: EVENT_DATA[type].description, payload: eventSchemaOf(type) as never }));

export interface PublishedEvent { readonly name: string; readonly version: 1; readonly payload: ImessageEvent; readonly eventId: string }

export interface PublishOptions {
  /** One call of `imessage.events.read`, as the application's own consumer. */
  readonly read: (input: { cursor?: string; limit: number; waitMs: number }) => Promise<{ events: ImessageEvent[]; cursor: string }>;
  /** Publishes one event: `(event) => application.emit(event)`. It must have kept the event when it resolves. */
  readonly emit: (event: PublishedEvent) => Promise<unknown>;
  readonly signal: AbortSignal;
  readonly onError?: (error: unknown) => void;
  readonly retryMs?: number;
}

/**
 * Moves the provider's events to the application's own until aborted. An event is released only after `emit` resolved
 * for it: a crash in between publishes it again, under the same id. It is for accounts of no tenant: an application's
 * events are the same for everyone who may subscribe to them, so it reports an event of one tenant and releases nothing.
 */
export async function publishImessageEvents({ read, emit, signal, onError, retryMs = 1_000 }: PublishOptions): Promise<void> {
  const aborted = new Promise<null>((resolve) => signal.addEventListener("abort", () => resolve(null), { once: true }));
  let cursor: string | undefined;
  while (!signal.aborted) {
    try {
      const reading = read({ ...(cursor !== undefined ? { cursor } : {}), limit: 100, waitMs: 20_000 });
      const page = await Promise.race([reading, aborted]);
      if (page === null) { reading.catch(() => undefined); return; }
      for (const event of page.events) {
        if (event.tenant !== undefined) throw new Error(`account ${event.account} belongs to one tenant; read its events with imessage.events.read`);
        await emit({ name: `imessage.${event.type}`, version: 1, payload: event, eventId: event.id });
      }
      cursor = page.cursor;
    } catch (error) {
      if (signal.aborted) return;
      onError?.(error);
      await Promise.race([new Promise((resolve) => setTimeout(resolve, retryMs)), aborted]);
    }
  }
}
