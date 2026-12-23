import { createTrigger, DEDUPE_KEY_PROPERTY, TriggerStrategy } from '@activepieces/pieces-framework';
import { appportAuth } from '../auth';
import { appportClient, AppPortConnection, Discovered } from '../common/client';
import { appportEvent } from '../common/event';
import { appportProps } from '../common/props';

export const newEvent = createTrigger({
  auth: appportAuth,
  name: 'new_event',
  classification: 'READ',
  displayName: 'New Event',
  description: 'Starts the flow when the application publishes an event. Events published while the flow or the application was unavailable are picked up afterwards.',
  aiMetadata: {
    description:
      "Fires once for each event the connected AppPort application publishes, in order, checked every minute. Keeps its place in the application's event log, so nothing is lost while either side is down; 'delivery.eventsMissedBefore' is true when the application no longer had some events. Prefer 'Event Delivered' when seconds matter and the application can reach this server.",
  },
  type: TriggerStrategy.POLLING,
  props: {
    events: appportProps.events({ required: false }),
  },
  sampleData: appportEvent.SAMPLE,
  async onEnable({ auth, propsValue, store, isRepublish }) {
    if (isRepublish && (await store.get<string>(CURSOR_KEY)) !== null) {
      return;
    }
    const connection = auth.props;
    const target = await appportClient.discover({ connection });
    const page = await appportClient.readEvents({ connection, target, query: { ...selection(propsValue.events), from: 'latest' } });
    await store.put(CURSOR_KEY, page.cursor);
    await store.delete(GAP_KEY);
  },
  async onDisable({ store, isRepublish }) {
    if (isRepublish) {
      return;
    }
    await store.delete(CURSOR_KEY);
    await store.delete(GAP_KEY);
  },
  async run({ auth, propsValue, store }) {
    const connection = auth.props;
    const target = await appportClient.discover({ connection });
    const cursor = await store.get<string>(CURSOR_KEY);
    const read = await readAll({ connection, target, events: propsValue.events, position: cursor === null ? { from: 'latest' } : { cursor }, pagesLeft: MAX_PAGES });
    const gap = read.gap || (await store.get<boolean>(GAP_KEY)) === true;
    await store.put(GAP_KEY, gap && read.events.length === 0);
    await store.put(CURSOR_KEY, read.cursor);
    return read.events.map((event, index) => {
      const item = appportEvent.fromLog({ event, application: target.manifest.application, eventsMissedBefore: gap && index === 0 });
      return { ...item, [DEDUPE_KEY_PROPERTY]: item.eventId };
    });
  },
  async test({ auth, propsValue }) {
    const connection = auth.props;
    const target = await appportClient.discover({ connection });
    const read = await readAll({ connection, target, events: propsValue.events, position: { from: 'earliest' }, pagesLeft: MAX_PAGES });
    return read.events
      .slice(-TEST_EVENTS)
      .reverse()
      .map((event) => appportEvent.fromLog({ event, application: target.manifest.application, eventsMissedBefore: false }));
  },
});

async function readAll({ connection, target, events, position, pagesLeft }: ReadAllParams): Promise<ReadAllResult> {
  const page = await appportClient.readEvents({ connection, target, query: { ...selection(events), ...position, limit: PAGE_SIZE } });
  if (!page.more || pagesLeft <= 1) {
    return page;
  }
  const rest = await readAll({ connection, target, events, position: { cursor: page.cursor }, pagesLeft: pagesLeft - 1 });
  return { events: [...page.events, ...rest.events], cursor: rest.cursor, gap: page.gap || rest.gap };
}

function selection(events: string[] | undefined): { events?: string[] } {
  return events === undefined || events.length === 0 ? {} : { events };
}

const CURSOR_KEY = 'appport_event_cursor';
const GAP_KEY = 'appport_event_gap';
const PAGE_SIZE = 100;
const MAX_PAGES = 10;
const TEST_EVENTS = 5;

type ReadAllParams = {
  connection: AppPortConnection;
  target: Discovered;
  events: string[] | undefined;
  position: { cursor: string } | { from: 'latest' | 'earliest' };
  pagesLeft: number;
};

type ReadAllResult = {
  events: Record<string, unknown>[];
  cursor: string;
  gap: boolean;
};
