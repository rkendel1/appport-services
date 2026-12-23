import { json } from './json';
import { AppPortManifest } from './manifest';

function fromLog({ event, application, eventsMissedBefore }: { event: Record<string, unknown>; application: AppPortManifest['application']; eventsMissedBefore: boolean }): FlowEvent {
  const identity = json.record(event['event']);
  return {
    eventId: json.text(event['eventId']) ?? '',
    event: json.text(identity['name']) ?? '',
    version: json.integer(identity['version']) ?? null,
    timestamp: json.text(event['timestamp']) ?? '',
    payload: event['payload'],
    source: { application: application.id, name: application.name, scope: json.text(event['scope']) ?? null, traceId: json.text(event['traceId']) ?? null },
    delivery: { via: 'poll', id: null, eventsMissedBefore },
  };
}

function fromWebhook({ body, origin }: { body: Record<string, unknown>; origin: string }): FlowEvent | undefined {
  const eventId = json.text(body['eventId']);
  const event = json.text(body['type']);
  if (eventId === undefined || event === undefined) {
    return undefined;
  }
  return {
    eventId,
    event,
    version: null,
    timestamp: json.text(body['timestamp']) ?? '',
    payload: body['data'],
    source: { application: origin, name: origin, scope: null, traceId: null },
    delivery: { via: 'webhook', id: json.text(body['id']) ?? null, eventsMissedBefore: false },
  };
}

const SAMPLE: FlowEvent = {
  eventId: 'evt_01MAHZ8Q4T7N2V5X9B3C6D8F0G',
  event: 'orders.held',
  version: 1,
  timestamp: '2026-04-17T10:30:00.000Z',
  payload: { orderId: 'ord_1042', reason: 'address_incomplete' },
  source: { application: 'com.example.orders', name: 'Orders', scope: null, traceId: null },
  delivery: { via: 'poll', id: null, eventsMissedBefore: false },
};

export const appportEvent = { fromLog, fromWebhook, SAMPLE };

export type FlowEvent = {
  eventId: string;
  event: string;
  version: number | null;
  timestamp: string;
  payload: unknown;
  source: { application: string; name: string; scope: string | null; traceId: string | null };
  delivery: { via: 'poll' | 'webhook'; id: string | null; eventsMissedBefore: boolean };
};
