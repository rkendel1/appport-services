import { createHmac } from 'node:crypto';
import { DEDUPE_KEY_PROPERTY } from '@activepieces/pieces-framework';
import { afterEach, describe, expect, it } from 'vitest';
import { appport } from '../src/index';
import { MANIFEST, memoryStore, startApplication } from './support/application';

type Application = Awaited<ReturnType<typeof startApplication>>;
let running: Application | undefined;
afterEach(async () => { await running?.close(); running = undefined; });

const trigger = (name: string): any => appport.triggers()[name];

async function eventLog({ keep = 1000 } = {}) {
  const events: { position: number; name: string }[] = [];
  let position = 0;
  let down = false;
  const application = await startApplication({
    answer: (body) => {
      if (down) return 'drop';
      const input = body['input'] as { events?: string[]; cursor?: string; from?: string; limit?: number };
      const oldest = Math.max(0, position - keep);
      const after = input.cursor === undefined ? (input.from === 'earliest' ? oldest : position) : Number(input.cursor);
      const page = events.filter((event) => event.position > Math.max(after, oldest) && (!input.events || input.events.includes(event.name))).slice(0, Math.min(input.limit ?? 100, 2));
      const last = page.at(-1)?.position ?? position;
      return {
        status: 200,
        response: { ok: true, output: { events: page.map((event) => ({ eventId: `evt_${event.position}`, event: { name: event.name, version: 1 }, timestamp: '2026-04-17T10:30:00.000Z', payload: { n: event.position } })), cursor: String(last), gap: after < oldest, more: last < position } },
      };
    },
  });
  running = application;
  return { application, emit: (name = 'orders.held') => { position += 1; events.push({ position, name }); }, setDown: (value: boolean) => { down = value; } };
}

describe('New Event', () => {
  const context = (application: Application, store: unknown, over: Record<string, unknown> = {}) => ({ auth: application.auth, propsValue: { events: ['orders.held'] }, store, ...over });
  const ids = (items: any[]) => items.map((item) => item.eventId);

  it('starts now, then delivers each event once, in order, across pages', async () => {
    const { application, emit } = await eventLog();
    const { store } = memoryStore();
    emit();
    await trigger('new_event').onEnable(context(application, store));
    expect(await trigger('new_event').run(context(application, store))).toEqual([]);
    [1, 2, 3, 4, 5].forEach(() => emit());
    const items = await trigger('new_event').run(context(application, store));
    expect(ids(items)).toEqual(['evt_2', 'evt_3', 'evt_4', 'evt_5', 'evt_6']);
    expect(items[0]).toEqual({
      eventId: 'evt_2',
      event: 'orders.held',
      version: 1,
      timestamp: '2026-04-17T10:30:00.000Z',
      payload: { n: 2 },
      source: { application: 'com.example.orders', name: 'Orders', scope: null, traceId: null },
      delivery: { via: 'poll', id: null, eventsMissedBefore: false },
      [DEDUPE_KEY_PROPERTY]: 'evt_2',
    });
    expect(await trigger('new_event').run(context(application, store))).toEqual([]);
  });

  it('picks up what was published while the application could not be reached', async () => {
    const { application, emit, setDown } = await eventLog();
    const { store } = memoryStore();
    await trigger('new_event').onEnable(context(application, store));
    setDown(true);
    emit();
    await expect(trigger('new_event').run(context(application, store))).rejects.toThrow('NO_ANSWER');
    setDown(false);
    emit();
    expect(ids(await trigger('new_event').run(context(application, store)))).toEqual(['evt_1', 'evt_2']);
  });

  it('says when events were lost, once, on the first event after the loss', async () => {
    const { application, emit } = await eventLog({ keep: 2 });
    const { store } = memoryStore();
    await trigger('new_event').onEnable(context(application, store));
    [1, 2, 3, 4].forEach(() => emit());
    const items = await trigger('new_event').run(context(application, store));
    expect(items.map((item: any) => [item.eventId, item.delivery.eventsMissedBefore])).toEqual([['evt_3', true], ['evt_4', false]]);
    emit();
    expect((await trigger('new_event').run(context(application, store)))[0].delivery.eventsMissedBefore).toBe(false);
  });

  it('remembers a loss until there is an event to report it on', async () => {
    const { application, emit } = await eventLog({ keep: 1 });
    const { store } = memoryStore();
    await trigger('new_event').onEnable(context(application, store));
    ['other.a', 'other.b', 'other.c'].forEach(emit);
    expect(await trigger('new_event').run(context(application, store))).toEqual([]);
    emit();
    expect((await trigger('new_event').run(context(application, store)))[0].delivery.eventsMissedBefore).toBe(true);
  });

  it('keeps its place when the flow is republished and forgets it when it is turned off', async () => {
    const { application, emit } = await eventLog();
    const { store, data } = memoryStore();
    await trigger('new_event').onEnable(context(application, store));
    emit();
    await trigger('new_event').onDisable(context(application, store, { isRepublish: true }));
    await trigger('new_event').onEnable(context(application, store, { isRepublish: true }));
    expect(ids(await trigger('new_event').run(context(application, store)))).toEqual(['evt_1']);
    await trigger('new_event').onDisable(context(application, store));
    expect([...data.keys()]).toEqual([]);
  });

  it('offers recent events for testing without moving its place', async () => {
    const { application, emit } = await eventLog();
    const { store, data } = memoryStore();
    [1, 2, 3, 4, 5, 6, 7].forEach(() => emit());
    expect(ids(await trigger('new_event').test(context(application, store)))).toEqual(['evt_7', 'evt_6', 'evt_5', 'evt_4', 'evt_3']);
    expect(data.size).toBe(0);
  });

  it('refuses to start on an application that keeps no events, instead of losing them quietly', async () => {
    const application = await startApplication({ manifest: { ...MANIFEST, capabilities: MANIFEST.capabilities.filter((item) => item.name !== 'appport.events.read') } });
    running = application;
    await expect(trigger('new_event').onEnable(context(application, memoryStore().store))).rejects.toThrow('does not keep its events');
  });
});

describe('Event Delivered', () => {
  const delivery = (over: Record<string, unknown> = {}) => JSON.stringify({ id: 'dlv_1', eventId: 'evt_1', type: 'orders.held', data: { orderId: 'ord_1' }, timestamp: '2026-04-17T10:30:00.000Z', ...over });
  const sign = ({ body, timestamp = new Date().toISOString(), secret = 'whsec' }: { body: string; timestamp?: string; secret?: string }) => ({
    'x-appport-timestamp': timestamp,
    'x-appport-signature-v2': createHmac('sha256', secret).update(`${timestamp}.${body}`).digest('hex'),
  });
  const auth = { props: { baseUrl: 'https://orders.example.com/', accessToken: 't', webhookSecret: 'whsec' } };
  const run = ({ body, headers, store = memoryStore().store, events = [] }: { body: string; headers: Record<string, string>; store?: unknown; events?: string[] }) =>
    trigger('event_delivered').run({ auth, propsValue: { events }, store, payload: { body: JSON.parse(body), rawBody: body, headers, queryParams: {} } });

  it('starts the flow for a signed delivery, once', async () => {
    const body = delivery();
    const { store } = memoryStore();
    expect(await run({ body, headers: sign({ body }), store })).toEqual([
      {
        eventId: 'evt_1',
        event: 'orders.held',
        version: null,
        timestamp: '2026-04-17T10:30:00.000Z',
        payload: { orderId: 'ord_1' },
        source: { application: 'https://orders.example.com', name: 'https://orders.example.com', scope: null, traceId: null },
        delivery: { via: 'webhook', id: 'dlv_1', eventsMissedBefore: false },
        [DEDUPE_KEY_PROPERTY]: 'evt_1',
      },
    ]);
    expect(await run({ body, headers: sign({ body }), store })).toEqual([]);
  });

  it('ignores unsigned, altered, wrongly signed and old deliveries, and events that were not selected', async () => {
    const body = delivery();
    expect(await run({ body, headers: {} })).toEqual([]);
    expect(await run({ body: delivery({ data: { orderId: 'ord_2' } }), headers: sign({ body }) })).toEqual([]);
    expect(await run({ body, headers: sign({ body, secret: 'other' }) })).toEqual([]);
    expect(await run({ body, headers: sign({ body, timestamp: new Date(Date.now() - 6 * 60_000).toISOString() }) })).toEqual([]);
    expect(await run({ body, headers: sign({ body, timestamp: 'yesterday' }) })).toEqual([]);
    expect(await run({ body, headers: sign({ body }), events: ['orders.released'] })).toEqual([]);
  });

  it('cannot be turned on without the secret', async () => {
    await expect(trigger('event_delivered').onEnable({ auth: { props: { baseUrl: 'https://a.example' } } })).rejects.toThrow('no Webhook Signing Secret');
  });
});
