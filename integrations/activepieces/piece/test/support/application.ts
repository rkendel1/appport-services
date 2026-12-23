import { createServer, IncomingMessage, Server } from 'node:http';
import { AddressInfo } from 'node:net';
import { AppConnectionType } from '@activepieces/pieces-framework';

export async function startApplication({ manifest = MANIFEST, discovery = {}, answer }: { manifest?: unknown; discovery?: Record<string, unknown>; answer?: Answer } = {}) {
  const requests: RecordedRequest[] = [];
  const server: Server = createServer((request, response) => {
    readBody(request)
      .then(async (body) => {
        requests.push({ method: request.method ?? '', path: request.url ?? '', authorization: request.headers.authorization, body });
        const reply = (status: number, value: unknown) => {
          response.writeHead(status, { 'content-type': 'application/json' });
          response.end(typeof value === 'string' ? value : JSON.stringify(value));
        };
        if (request.url === '/.well-known/appport') {
          return reply(200, { protocol: 'appport/1', manifest: '/appport/manifest', endpoint: '/appport', ...discovery });
        }
        if (request.url === '/appport/manifest') {
          return reply(200, manifest);
        }
        const result = await answer?.(body);
        if (result === 'hang') {
          return;
        }
        if (result === 'drop' || result === undefined) {
          return request.socket.destroy();
        }
        return 'raw' in result
          ? reply(result.status, result.raw)
          : reply(result.status, { protocol: 'appport/1', type: 'response', requestId: body['requestId'], ...result.response });
      })
      .catch(() => request.socket.destroy());
  });
  await new Promise<void>((resolve) => server.listen(0, '127.0.0.1', resolve));
  const { port } = server.address() as AddressInfo;
  const baseUrl = `http://127.0.0.1:${port}`;
  return {
    baseUrl,
    requests,
    calls: () => requests.filter((request) => request.method === 'POST').map((request) => request.body),
    auth: { type: AppConnectionType.CUSTOM_AUTH, props: { baseUrl, accessToken: 'token-1', webhookSecret: 'whsec' } },
    close: () => new Promise<void>((resolve) => { server.closeAllConnections(); server.close(() => resolve()); }),
  };
}

async function readBody(request: IncomingMessage): Promise<Record<string, unknown>> {
  const chunks: Buffer[] = [];
  for await (const chunk of request) {
    chunks.push(chunk);
  }
  return chunks.length === 0 ? {} : JSON.parse(Buffer.concat(chunks).toString('utf8'));
}

export function memoryStore() {
  const data = new Map<string, unknown>();
  return {
    data,
    store: {
      get: async (key: string) => data.get(key) ?? null,
      put: async (key: string, value: unknown) => { data.set(key, value); return value; },
      delete: async (key: string) => { data.delete(key); },
    },
  };
}

function capability({ name, version = 1, ...definition }: { name: string; version?: number } & Record<string, unknown>) {
  return { name, versions: [version], latestVersion: version, kind: 'request', authorization: [], definitions: [{ version, kind: 'request', authorization: [], idempotency: 'unsupported', inputSchema: { type: 'object', properties: {}, additionalProperties: false }, ...definition }] };
}

const orderInput = { type: 'object', properties: { orderId: { type: 'string' } }, required: ['orderId'], additionalProperties: false };

export const MANIFEST = {
  protocol: 'appport/1',
  application: { id: 'com.example.orders', name: 'Orders', version: '2.1.0', description: 'Order desk' },
  capabilities: [
    capability({ name: 'appport.manifest', effect: 'observation' }),
    capability({ name: 'appport.invocation.status', effect: 'observation' }),
    capability({ name: 'appport.events.read', effect: 'observation' }),
    capability({ name: 'orders.get', description: 'Look up an order', effect: 'observation', authorization: ['orders.read'], inputSchema: orderInput }),
    capability({ name: 'orders.hold', description: 'Put an order on hold', effect: 'consequential', authorization: ['orders.write'], idempotency: 'supported', timeoutMs: 5000, inputSchema: orderInput }),
    capability({ name: 'gate.open', description: 'Open the gate', effect: 'consequential', authorization: ['gate.actuate'], inputSchema: { type: 'object', properties: { angle: { type: 'integer', maximum: 90 } } } }),
    capability({ name: 'orders.archive', description: 'Archive an order', inputSchema: orderInput }),
    { ...capability({ name: 'orders.tail' }), definitions: [{ version: 1, kind: 'stream', authorization: [] }] },
    { name: 'orders.find', versions: [1, 2], latestVersion: 2, kind: 'request', definitions: [{ version: 1, kind: 'request', effect: 'observation', deprecated: { reason: 'use 2' } }, { version: 2, kind: 'request', effect: 'observation' }] },
  ],
  events: [{ name: 'orders.held', versions: [1], latestVersion: 1, description: 'An order was put on hold', authorization: ['orders.read'], payloadSchema: orderInput }],
  attributes: { 'appport.integration/1': { capabilities: { 'gate.open@1': { effects: [{ type: 'physical.actuation', description: 'The gate moves.' }], approval: { required: true, approver: 'shift lead' }, preconditions: ['Nobody is in the lane.'] } } } },
};

export type Answer = (body: Record<string, unknown>) => Reply | Promise<Reply>;
type Reply = { status: number; response: Record<string, unknown> } | { status: number; raw: unknown } | 'hang' | 'drop' | undefined;
type RecordedRequest = { method: string; path: string; authorization: string | undefined; body: Record<string, unknown> };
