import { randomUUID } from 'node:crypto';
import { setTimeout as delay } from 'node:timers/promises';
import { AuthenticationType, httpClient, HttpError, HttpMethod } from '@activepieces/pieces-common';
import { json } from './json';
import { AppPortCapability, AppPortManifest, appportManifest } from './manifest';
import { AppPortOutcome, appportOutcome } from './outcome';

async function fetchManifest({ connection }: { connection: AppPortConnection }): Promise<AppPortManifest> {
  const { manifest } = await discover({ connection });
  return manifest;
}

async function discover({ connection }: { connection: AppPortConnection }): Promise<Discovered> {
  const origin = originOf(connection.baseUrl);
  const discovery = json.record(await getJson({ url: `${origin}${WELL_KNOWN_PATH}`, connection }));
  if (discovery['protocol'] !== appportManifest.PROTOCOL) {
    throw new Error(`${origin} is not an AppPort application: ${WELL_KNOWN_PATH} does not announce ${appportManifest.PROTOCOL}.`);
  }
  const manifest = appportManifest.parseManifest(
    await getJson({ url: sameOrigin({ origin, path: discovery['manifest'], fallback: '/appport/manifest' }), connection })
  );
  if (manifest === undefined) {
    throw new Error(`${origin} published a manifest that is not a valid ${appportManifest.PROTOCOL} manifest.`);
  }
  return { manifest, endpoint: sameOrigin({ origin, path: discovery['endpoint'], fallback: '/appport' }) };
}

async function invoke({ connection, target, capability, input, options }: InvokeParams): Promise<AppPortOutcome> {
  const requestId = newRequestId();
  const outcome = await send({
    connection,
    endpoint: target.endpoint,
    requestId,
    capability: { name: capability.name, version: capability.version },
    input,
    options: {
      ...options,
      idempotencyKey: options.idempotencyKey ?? (capability.acceptsIdempotencyKey ? requestId : undefined),
      timeoutMs: options.timeoutMs ?? capability.timeoutMs,
    },
  });
  if (outcome.outcome !== 'unknown' || capability.effect === 'observation' || !appportManifest.serves({ manifest: target.manifest, name: STATUS_CAPABILITY })) {
    return outcome;
  }
  return settle({ connection, target, outcome, attemptsLeft: SETTLE_ATTEMPTS });
}

async function settle({ connection, target, outcome, attemptsLeft }: SettleParams): Promise<AppPortOutcome> {
  const recorded = await status({ connection, target, query: { requestId: outcome.requestId } });
  const answer = recorded.outcome === 'succeeded' ? json.record(recorded.output) : {};
  if (answer['status'] === 'succeeded') {
    return { outcome: 'succeeded', requestId: outcome.requestId, output: answer['output'], decision: undefined };
  }
  if (answer['status'] === 'failed') {
    return { ...outcome, outcome: 'failed' };
  }
  if (answer['status'] !== 'in_progress' || attemptsLeft <= 1) {
    return outcome;
  }
  await delay(SETTLE_DELAY_MS);
  return settle({ connection, target, outcome, attemptsLeft: attemptsLeft - 1 });
}

async function status({ connection, target, query }: StatusParams): Promise<AppPortOutcome> {
  return send({
    connection,
    endpoint: target.endpoint,
    capability: { name: STATUS_CAPABILITY, version: 1 },
    input: query,
    options: {},
  });
}

async function readEvents({ connection, target, query }: ReadEventsParams): Promise<EventPage> {
  if (!appportManifest.serves({ manifest: target.manifest, name: EVENTS_CAPABILITY })) {
    throw new Error(
      `${target.manifest.application.name} does not keep its events for later reading (${EVENTS_CAPABILITY}@1 is not in its manifest), so it cannot be polled without losing events. Turn on its event log, or use the 'Event Delivered' trigger.`
    );
  }
  const outcome = await send({
    connection,
    endpoint: target.endpoint,
    capability: { name: EVENTS_CAPABILITY, version: 1 },
    input: query,
    options: {},
  });
  if (outcome.outcome !== 'succeeded') {
    throw new Error(appportOutcome.describe({ outcome, capabilityId: `${EVENTS_CAPABILITY}@1` }));
  }
  const page = json.record(outcome.output);
  const cursor = json.text(page['cursor']);
  if (cursor === undefined || !Array.isArray(page['events'])) {
    throw new Error(`${EVENTS_CAPABILITY}@1 answered without events and a cursor.`);
  }
  return { events: page['events'].filter(json.isRecord), cursor, gap: page['gap'] === true, more: page['more'] === true };
}

async function send({ connection, endpoint, capability, input, options, requestId = newRequestId() }: SendParams): Promise<AppPortOutcome> {
  try {
    const response = await httpClient.sendRequest({
      method: HttpMethod.POST,
      url: endpoint,
      ...authentication(connection),
      body: {
        protocol: appportManifest.PROTOCOL,
        type: 'request',
        requestId,
        capability,
        input,
        ...(options.idempotencyKey === undefined ? {} : { idempotencyKey: options.idempotencyKey }),
        ...(options.timeoutMs === undefined ? {} : { timeoutMs: options.timeoutMs }),
        ...(options.traceId === undefined ? {} : { traceId: options.traceId }),
        ...(options.approvalRef === undefined ? {} : { invocation: { approvalRef: options.approvalRef } }),
      },
      timeout: (options.timeoutMs ?? DEFAULT_TIMEOUT_MS) + ANSWER_MARGIN_MS,
      retries: 0,
      followRedirects: false,
      redactBodyInErrors: true,
    });
    return appportOutcome.fromResponse({ response: response.body, requestId });
  } catch (error) {
    if (error instanceof HttpError) {
      return appportOutcome.fromResponse({ response: error.response.body, requestId });
    }
    const message = networkMessage(error);
    return neverConnected(error) ? appportOutcome.notSent({ requestId, message }) : appportOutcome.noAnswer({ requestId, message });
  }
}

function newRequestId(): string {
  return `req_${randomUUID()}`;
}

async function getJson({ url, connection }: { url: string; connection: AppPortConnection }): Promise<unknown> {
  try {
    const response = await httpClient.sendRequest({
      method: HttpMethod.GET,
      url,
      ...authentication(connection),
      timeout: DISCOVERY_TIMEOUT_MS,
      retries: 1,
      followRedirects: false,
    });
    return response.body;
  } catch (error) {
    const reason = error instanceof HttpError ? `it answered HTTP ${error.response.status}` : networkMessage(error);
    throw new Error(`Could not read ${url}: ${reason}`);
  }
}

function authentication({ accessToken }: AppPortConnection) {
  return accessToken ? { authentication: { type: AuthenticationType.BEARER_TOKEN as const, token: accessToken } } : {};
}

function originOf(baseUrl: string): string {
  const url = URL.canParse(baseUrl.trim()) ? new URL(baseUrl.trim()) : undefined;
  if (url === undefined || !['http:', 'https:'].includes(url.protocol)) {
    throw new Error("The Application URL must start with 'https://' or 'http://'.");
  }
  return url.origin;
}

function sameOrigin({ origin, path, fallback }: { origin: string; path: unknown; fallback: string }): string {
  const url = new URL(json.text(path) ?? fallback, origin);
  if (url.origin !== origin) {
    throw new Error(`${origin} announces an AppPort endpoint on ${url.origin}. The access token is only sent to the Application URL, so connect to ${url.origin} directly.`);
  }
  return url.toString();
}

function networkMessage(error: unknown): string {
  if (!(error instanceof Error)) {
    return 'The connection failed.';
  }
  if (error.name === 'AbortError') {
    return 'No answer arrived in time.';
  }
  return error.cause instanceof Error ? `${error.message} (${error.cause.message || causeCode(error)})` : error.message;
}

function neverConnected(error: unknown): boolean {
  return NEVER_CONNECTED_CODES.includes(causeCode(error));
}

function causeCode(error: unknown): string {
  const cause = error instanceof Error ? error.cause : undefined;
  return cause instanceof Error && 'code' in cause && typeof cause.code === 'string' ? cause.code : '';
}

const WELL_KNOWN_PATH = '/.well-known/appport';
const STATUS_CAPABILITY = 'appport.invocation.status';
const EVENTS_CAPABILITY = 'appport.events.read';
const DISCOVERY_TIMEOUT_MS = 15_000;
const DEFAULT_TIMEOUT_MS = 60_000;
const ANSWER_MARGIN_MS = 5_000;
const SETTLE_ATTEMPTS = 3;
const SETTLE_DELAY_MS = 1_000;
const NEVER_CONNECTED_CODES = ['ECONNREFUSED', 'ENOTFOUND', 'EAI_AGAIN', 'UND_ERR_CONNECT_TIMEOUT'];

export const appportClient = { fetchManifest, discover, invoke, status, readEvents, STATUS_CAPABILITY };

export type AppPortConnection = {
  baseUrl: string;
  accessToken?: string;
};

export type Discovered = {
  manifest: AppPortManifest;
  endpoint: string;
};

export type InvocationOptions = {
  idempotencyKey?: string;
  timeoutMs?: number;
  traceId?: string;
  approvalRef?: string;
};

export type EventPage = {
  events: Record<string, unknown>[];
  cursor: string;
  gap: boolean;
  more: boolean;
};

type InvokeParams = {
  connection: AppPortConnection;
  target: Discovered;
  capability: AppPortCapability;
  input: unknown;
  options: InvocationOptions;
};

type SettleParams = {
  connection: AppPortConnection;
  target: Discovered;
  outcome: Extract<AppPortOutcome, { outcome: 'rejected' | 'failed' | 'unknown' }>;
  attemptsLeft: number;
};

type StatusParams = {
  connection: AppPortConnection;
  target: Discovered;
  query: Record<string, unknown>;
};

type ReadEventsParams = {
  connection: AppPortConnection;
  target: Discovered;
  query: Record<string, unknown>;
};

type SendParams = {
  connection: AppPortConnection;
  endpoint: string;
  capability: { name: string; version: number };
  input: unknown;
  options: InvocationOptions;
  requestId?: string;
};
