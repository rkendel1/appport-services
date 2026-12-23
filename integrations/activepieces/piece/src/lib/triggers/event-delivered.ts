import { createHash, createHmac, timingSafeEqual } from 'node:crypto';
import { createTrigger, DEDUPE_KEY_PROPERTY, MarkdownVariant, Property, Store, TriggerStrategy } from '@activepieces/pieces-framework';
import { appportAuth } from '../auth';
import { appportEvent } from '../common/event';
import { json } from '../common/json';
import { appportProps } from '../common/props';

export const eventDelivered = createTrigger({
  auth: appportAuth,
  name: 'event_delivered',
  classification: 'READ',
  displayName: 'Event Delivered',
  description: 'Starts the flow the moment the application delivers a signed event to it.',
  aiMetadata: {
    description:
      "Fires immediately when the connected AppPort application delivers an event to this flow's webhook URL. The URL must be registered in the application once, and the connection must hold the webhook signing secret; unsigned, altered or old deliveries are ignored. Use 'New Event' when the application cannot reach this server or cannot deliver webhooks.",
  },
  type: TriggerStrategy.WEBHOOK,
  props: {
    setup: Property.MarkDown({
      variant: MarkdownVariant.INFO,
      value:
        "Register this URL as a webhook endpoint in your AppPort application:\n```text\n{{webhookUrl}}\n```\nThen put the endpoint's signing secret in the **Webhook Signing Secret** field of the connection.",
    }),
    events: appportProps.events({ required: false }),
  },
  sampleData: { ...appportEvent.SAMPLE, delivery: { via: 'webhook', id: 'dlv_7c1f', eventsMissedBefore: false } },
  async onEnable({ auth }) {
    if (!auth.props.webhookSecret) {
      throw new Error("The connection has no Webhook Signing Secret, so deliveries could not be verified. Add the secret to the connection, or use the 'New Event' trigger.");
    }
  },
  async onDisable() {
    return;
  },
  async run({ auth, payload, propsValue, store }) {
    const secret = auth.props.webhookSecret;
    const rawBody = payload.rawBody;
    if (!secret || typeof rawBody !== 'string' || !isAuthentic({ headers: payload.headers, rawBody, secret })) {
      return [];
    }
    const event = appportEvent.fromWebhook({ body: json.record(json.parse(rawBody)), origin: new URL(auth.props.baseUrl).origin });
    const selected = propsValue.events ?? [];
    if (event === undefined || (selected.length > 0 && !selected.includes(event.event)) || (await alreadySeen({ store, eventId: event.eventId }))) {
      return [];
    }
    return [{ ...event, [DEDUPE_KEY_PROPERTY]: event.eventId }];
  },
});

function isAuthentic({ headers, rawBody, secret }: { headers: Record<string, string>; rawBody: string; secret: string }): boolean {
  const timestamp = headerOf({ headers, name: 'x-appport-timestamp' });
  const signature = headerOf({ headers, name: 'x-appport-signature-v2' });
  if (timestamp === undefined || signature === undefined || !(Math.abs(Date.now() - Date.parse(timestamp)) <= MAX_AGE_MS)) {
    return false;
  }
  const expected = Buffer.from(createHmac('sha256', secret).update(`${timestamp}.${rawBody}`).digest('hex'), 'utf8');
  const actual = Buffer.from(signature, 'utf8');
  return expected.length === actual.length && timingSafeEqual(expected, actual);
}

function headerOf({ headers, name }: { headers: Record<string, string>; name: string }): string | undefined {
  return Object.entries(headers).find(([key]) => key.toLowerCase() === name)?.[1];
}

async function alreadySeen({ store, eventId }: { store: Store; eventId: string }): Promise<boolean> {
  const slot = createHash('sha256').update(eventId).digest().readUInt32BE(0) % SEEN_SLOTS;
  const key = `appport_seen_${slot}`;
  if ((await store.get<string>(key)) === eventId) {
    return true;
  }
  await store.put(key, eventId);
  return false;
}

const MAX_AGE_MS = 5 * 60 * 1000;
const SEEN_SLOTS = 500;
