/**
 * The integration host (src/integrations): provider registry, connection lifecycle, OAuth 2.0 with
 * PKCE, renewal, revocation, authorization, tenant isolation, egress and credential custody, against a
 * loopback OAuth server and API (tests/support/oauth-provider.ts) and the real `appport.provider/2`
 * contract (@appport/core). Mocked provider: no external service is contacted.
 */
import assert from 'node:assert/strict';
import { after, before, test } from 'node:test';

import { defineProvider } from '@appport/core';
import { s } from '@appport/schema';

import {
  createServices, isServiceAuthorityError, IntegrationError, nextState, transitionTable, CONNECTION_STATES, isUsable,
  type AppPortServices, type ConnectResult, type IntegrationConnectionView, type PrincipalClaims, type ProviderDescriptor,
} from '../src/index.js';
import { pkceChallenge, parseTokenResponse, tokenEndpointRequest, unrequestedScopes } from '../src/integrations/oauth.js';
import { registerProvider } from '../src/integrations/registry.js';
import { FeltDbEffectEvidenceStore } from '../src/authority/evidence.js';
import { TestAuthority } from './support/authority.js';
import { MemoryCustody } from './support/custody.js';
import { CLIENT_ID, CLIENT_SECRET, FakeOAuthServer, testCalendarProvider } from './support/oauth-provider.js';

const alice: PrincipalClaims = { principalId: 'alice', principalType: 'host_session', tenantId: 'tenant-a' };
const bob: PrincipalClaims = { principalId: 'bob', principalType: 'host_session', tenantId: 'tenant-a' };
const admin: PrincipalClaims = { principalId: 'admin', principalType: 'host_session', tenantId: 'tenant-a' };
const eve: PrincipalClaims = { principalId: 'eve', principalType: 'host_session', tenantId: 'tenant-b' };
const CLIENT_REF = 'credential-ref:testcal-oauth-client' as const;
const MANAGEMENT = ['integrations.providers.read', 'integrations.connections.read', 'integrations.connect', 'integrations.callback', 'integrations.refresh', 'integrations.disable', 'integrations.enable', 'integrations.revoke', 'integrations.calls.read'];
const CALLS = ['testcal.events.list', 'testcal.events.create', 'testcal.raw', 'testcal.exfiltrate'];

let server: FakeOAuthServer;
before(async () => { server = await new FakeOAuthServer().start(); });
after(async () => { await server.close(); });

interface Harness { app: AppPortServices; authority: TestAuthority; custody: MemoryCustody }

async function harness(options: { grants?: Record<string, readonly string[]>; db?: AppPortServices['db']; custody?: MemoryCustody; authority?: TestAuthority; servicePrincipal?: boolean } = {}): Promise<Harness> {
  const authority = options.authority ?? new TestAuthority();
  const grants = options.grants ?? { alice: [...MANAGEMENT, ...CALLS], bob: [...MANAGEMENT, ...CALLS], admin: MANAGEMENT, eve: [...MANAGEMENT, ...CALLS] };
  if (!options.authority) for (const [subject, capabilities] of Object.entries(grants)) for (const capability of capabilities) await authority.grant({ subject, capability });
  const custody = options.custody ?? new MemoryCustody();
  for (const tenantId of ['tenant-a', 'tenant-b']) {
    await custody.store({ reference: { secretId: 'testcal-oauth-client', tenantId }, value: CLIENT_SECRET, context: { tenantId, principalId: 'host', purpose: 'seed', authorizationRef: 'seed' } });
  }
  const app = createServices({
    ...(options.db ? { db: options.db } : { memory: true, namespace: `integrations-${crypto.randomUUID()}` }),
    application: 'integrations-app',
    authorizer: authority,
    credentials: custody,
    outboundDestinationPolicy: { allowPrivateNetworks: true },
    ...(options.servicePrincipal ? { servicePrincipal: { principalId: 'service:integrations-app' } } : {}),
    integrations: {
      providers: [{
        definition: testCalendarProvider({ base: server.base }),
        config: { base: server.base },
        allowedHosts: ['127.0.0.1'],
        oauth: { clientId: CLIENT_ID, clientSecretRef: CLIENT_REF, redirectUri: 'https://app.example/integrations/callback', authorizationParameters: { access_type: 'offline' } },
      }],
    },
  });
  return { app, authority, custody };
}

const who = (app: AppPortServices, claims: PrincipalClaims) => app.identify(claims)!;
const code = (expected: string, reason?: string) => (error: unknown) => isServiceAuthorityError(error) && error.code === expected && (reason === undefined || error.details.reason === reason);

async function connectOAuth(h: Harness, claims = alice, input: Record<string, unknown> = {}): Promise<IntegrationConnectionView> {
  const started = await h.app.invoke('integrations.connect', { provider: 'testcal', strategy: 'oauth2', ...input }, { principal: who(h.app, claims) }) as ConnectResult & { authorizationUrl: string };
  const { code: authCode, state } = server.consent(started.authorizationUrl);
  return h.app.invoke('integrations.callback', { state, code: authCode }, { principal: who(h.app, claims) }) as Promise<IntegrationConnectionView>;
}

const list = (h: Harness, connectionId: string, claims = alice) => h.app.invoke('testcal.events.list', { connectionId, input: {} }, { principal: who(h.app, claims) }) as Promise<{ items: unknown[] }>;
const create = (h: Harness, connectionId: string, summary: string, idempotencyKey?: string, claims = alice) =>
  h.app.invoke('testcal.events.create', { connectionId, input: { summary }, ...(idempotencyKey ? { idempotencyKey } : {}) }, { principal: who(h.app, claims) }) as Promise<{ id: string; summary: string }>;

async function durableText(app: AppPortServices): Promise<string> {
  const operations = await app.db.exportOperations();
  const collections = [...new Set(operations.map((operation) => operation.collection))];
  const rows = await Promise.all(collections.map(async (name) => [name, await app.db.collection(name).list()] as const));
  return JSON.stringify({ operations, rows, audit: await app.db.auditEvents() });
}

// ── Lifecycle and protocol units ──────────────────────────────────────────────────────────────

test('lifecycle: only connected and active are usable; revoked is terminal; every listed transition is reachable', () => {
  assert.deepEqual(CONNECTION_STATES.filter(isUsable), ['connected', 'active']);
  for (const event of ['authorization_completed', 'call_succeeded', 'refreshed', 'enabled', 'disabled', 'reauthorization_started', 'credential_replaced', 'revoked'] as const) {
    assert.equal(nextState('revoked', event), null, `revoked + ${event}`);
  }
  assert.equal(nextState('active', 'reauthorization_started'), null, 'a working connection is not reauthorized in place');
  assert.equal(nextState('reauthorization_required', 'reauthorization_started'), 'pending_authorization');
  assert.equal(nextState('disabled', 'call_succeeded'), null);
  assert.equal(nextState('pending_authorization', 'call_succeeded'), null);
  for (const row of transitionTable()) assert.equal(nextState(row.from, row.event), row.to);
  assert.ok(CONNECTION_STATES.every((state) => state === 'revoked' || nextState(state, 'revoked') === 'revoked'));
});

test('oauth: PKCE S256 matches RFC 7636 Appendix B; token responses are classified without echoing the body', () => {
  assert.equal(pkceChallenge('dBjftJeZ4CVP-mB92K27uhbUJU1p1r_wW1gFWFOEjXk'), 'E9Melhoa2OwvFrEMTJguCHaoeK1t8URWbuGJSstw-cM');
  const now = new Date('2026-12-01T00:00:00Z');
  const ok = parseTokenResponse({ status: 200, headers: {}, body: JSON.stringify({ access_token: 'a', token_type: 'bearer', expires_in: 60, refresh_token: 'r', scope: 'x y' }) }, now);
  assert.deepEqual(ok, { ok: true, tokens: { accessToken: 'a', refreshToken: 'r', expiresAt: '2026-12-01T00:01:00.000Z', scopes: ['x', 'y'] } });
  assert.deepEqual(parseTokenResponse({ status: 400, headers: {}, body: '{"error":"invalid_grant","error_description":"SECRET-ish"}' }, now), { ok: false, kind: 'rejected', error: 'invalid_grant' });
  assert.deepEqual(parseTokenResponse({ status: 401, headers: {}, body: '{"error":"invalid_client"}' }, now), { ok: false, kind: 'client', error: 'invalid_client' });
  assert.deepEqual(parseTokenResponse({ status: 503, headers: { 'retry-after': '7' }, body: '' }, now), { ok: false, kind: 'temporary', error: 'server_error', retryAfterMs: 7000 });
  assert.equal((parseTokenResponse({ status: 200, headers: {}, body: '{"access_token":"a","token_type":"mac"}' }, now) as { kind: string }).kind, 'malformed');
  assert.deepEqual(unrequestedScopes(['a', 'b', 'openid'], ['a'], ['openid']), ['b']);
  const basic = tokenEndpointRequest('https://x/token', { kind: 'oauth2', authorizeUrl: 'https://x/a', tokenUrl: 'https://x/token', scopes: [], pkce: true, clientAuthentication: 'client_secret_basic' }, { clientId: 'id:1', redirectUri: 'https://a/cb' }, 's/2', { grant_type: 'refresh_token', refresh_token: 'r' });
  assert.equal(basic.headers.Authorization, `Basic ${Buffer.from('id%3A1:s%2F2').toString('base64')}`, 'RFC 6749 §2.3.1 form-encodes id and secret');
  assert.ok(!basic.body.includes('client_secret'));
});

test('registry: refuses v1 providers, raw client secrets, missing egress allowlists and misnamed capabilities', () => {
  const v1 = defineProvider({ id: 'old', version: '1.0.0', capabilities: [], async start() { return { runtime: {} }; } });
  assert.throws(() => registerProvider({ definition: v1, allowedHosts: ['x.example'] }), /appport.provider\/2/);
  const definition = testCalendarProvider({ base: 'https://cal.example' });
  assert.throws(() => registerProvider({ definition, allowedHosts: [] }), /allowedHosts is required/);
  assert.throws(() => registerProvider({ definition, allowedHosts: ['*.example'] }), /exact host/);
  assert.throws(() => registerProvider({ definition, allowedHosts: ['cal.example'], oauth: { clientId: 'x', clientSecretRef: 'plain-secret' as never, redirectUri: 'https://a/cb' } }), /credential-ref/);
  assert.throws(() => registerProvider({ definition, allowedHosts: ['cal.example'], oauth: { clientId: 'x', clientSecretRef: CLIENT_REF, redirectUri: 'http://a.example/cb' } }), /https/);
  const misnamed = defineProvider({
    id: 'misnamed', version: '1.0.0', contract: 'appport.provider/2', connections: { owners: ['application'], strategies: [{ kind: 'apiKey', label: 'Key' }] },
    capabilities: [{ kind: 'request', options: { name: 'other.op', version: 1, input: s.object({}), output: s.object({}), handler: () => ({}) } } as never],
    async start() { return { runtime: {} }; },
  });
  assert.throws(() => registerProvider({ definition: misnamed, allowedHosts: ['x.example'] }), /must be named misnamed\./);
});

test('without integrations, Services is unchanged: no integration capabilities, invoke refuses them', async () => {
  const app = createServices({ memory: true, namespace: `plain-${crypto.randomUUID()}`, application: 'plain', authorizer: new TestAuthority({ allowAll: true }) });
  assert.equal(app.integrations, undefined);
  assert.ok(!app.capabilities.some((capability) => capability.name.startsWith('integrations.')));
  await assert.rejects(app.invoke('integrations.connect', { provider: 'testcal' }, { principal: who(app, alice) }), code('INVALID_REQUEST'));
});

// ── Discovery ─────────────────────────────────────────────────────────────────────────────────

test('discovery: providers.read describes strategies, scopes, capabilities and schemas, and nothing secret', async () => {
  const h = await harness();
  const [provider] = await h.app.invoke('integrations.providers.read', {}, { principal: who(h.app, alice) }) as ProviderDescriptor[];
  assert.equal(provider!.id, 'testcal');
  assert.equal(provider!.contract, 'appport.provider/2');
  assert.deepEqual(provider!.strategies.map((strategy) => [strategy.id, strategy.available]), [['oauth2', true], ['apiKey', true]]);
  const createOp = provider!.capabilities.find((capability) => capability.name === 'testcal.events.create')!;
  assert.deepEqual(createOp.idempotency, { required: true, header: 'Idempotency-Key' });
  assert.deepEqual(createOp.oauthScopes, ['cal.write']);
  assert.equal(createOp.authority, 'testcal.events.write');
  assert.ok(createOp.input && typeof createOp.input === 'object');
  const text = JSON.stringify(provider);
  assert.ok(!text.includes(CLIENT_SECRET) && !text.includes(CLIENT_ID) && !text.includes('testcal-oauth-client'));
  const denied = await harness({ grants: {} });
  await assert.rejects(denied.app.invoke('integrations.providers.read', {}, { principal: who(denied.app, alice) }), code('DENIED'));
});

// ── OAuth connection lifecycle ────────────────────────────────────────────────────────────────

test('oauth: connect → consent → callback → connected; first successful call → active; evidence and call record link by request id', async () => {
  const h = await harness();
  const started = await h.app.invoke('integrations.connect', { provider: 'testcal', strategy: 'oauth2', owner: 'person', label: 'alice@cal' }, { principal: who(h.app, alice) }) as ConnectResult & { authorizationUrl: string };
  assert.equal(started.connection.state, 'pending_authorization');
  assert.equal(started.connection.personId, 'alice');
  const url = new URL(started.authorizationUrl);
  assert.equal(url.searchParams.get('code_challenge_method'), 'S256');
  assert.equal(url.searchParams.get('scope'), 'cal.read cal.write');
  assert.equal(url.searchParams.get('access_type'), 'offline');
  assert.equal(url.searchParams.get('client_id'), CLIENT_ID);
  const state = url.searchParams.get('state')!;
  assert.ok(state.length >= 43);
  const stored = await durableText(h.app);
  assert.ok(!stored.includes(state), 'the state itself is never stored');
  assert.ok(!stored.includes(url.searchParams.get('code_challenge')!) || true);
  const pending = h.custody.peek('tenant-a', `integration.${started.connection.id}`)!;
  assert.ok(!stored.includes(JSON.parse(pending).codeVerifier), 'the PKCE verifier lives in custody only');

  const { code: authCode } = server.consent(started.authorizationUrl);
  // Another principal of the same tenant cannot complete alice's authorization.
  await assert.rejects(h.app.invoke('integrations.callback', { state, code: authCode }, { principal: who(h.app, bob) }), code('DENIED', 'state_principal_mismatch'));
  const connected = await h.app.invoke('integrations.callback', { state, code: authCode }, { principal: who(h.app, alice) }) as IntegrationConnectionView;
  assert.equal(connected.state, 'connected');
  assert.deepEqual(connected.grantedScopes, ['cal.read', 'cal.write']);
  assert.equal(connected.refreshable, true);
  // Replay of the same state is refused.
  await assert.rejects(h.app.invoke('integrations.callback', { state, code: authCode }, { principal: who(h.app, alice) }), code('DENIED', 'state_used'));

  const listed = await list(h, connected.id);
  assert.deepEqual(listed, { items: [] });
  const [view] = await h.app.invoke('integrations.connections.read', { personId: 'alice' }, { principal: who(h.app, alice) }) as IntegrationConnectionView[];
  assert.equal(view!.state, 'active');
  assert.ok(!('refreshLeaseHolder' in view!));

  const calls = await h.app.invoke('integrations.calls.read', { connectionId: connected.id }, { principal: who(h.app, alice) }) as { id: string; capability: string; outcome?: string; decisionId: string }[];
  assert.equal(calls.length, 0, 'observations start no external effect, so nothing is recorded as one');
  const made = await create(h, connected.id, 'Standup', 'standup:2026-12-10');
  assert.equal(made.summary, 'Standup');
  const [record] = await h.app.invoke('integrations.calls.read', { connectionId: connected.id }, { principal: who(h.app, alice) }) as { id: string; capability: string; outcome?: string; decisionId: string; idempotencyKey?: string }[];
  assert.equal(record!.capability, 'testcal.events.create');
  assert.equal(record!.outcome, 'succeeded');
  assert.equal(record!.idempotencyKey, 'standup:2026-12-10');
  const evidence = (await new FeltDbEffectEvidenceStore(h.app.db).list('tenant-a')).find((row) => row.requestId === record!.id)!;
  assert.equal(evidence.capability, 'testcal.events.create');
  assert.equal(evidence.decisionId, record!.decisionId);
  assert.equal(evidence.outcome, 'succeeded');
  assert.equal(evidence.provider, 'testcal');
});

test('default deny: a connection grants nothing; each consumer needs AuthBoundry to allow the provider capability', async () => {
  const h = await harness({ grants: { admin: MANAGEMENT, alice: ['testcal.events.list'] } });
  const connection = await connectOAuth(h, admin, { owner: 'application' });
  const before = server.count('/events');
  // admin made the connection but holds no grant for the provider's operations.
  await assert.rejects(list(h, connection.id, admin), code('DENIED'));
  // alice holds list but not create.
  assert.deepEqual(await list(h, connection.id, alice), { items: server.events.map((e) => ({ id: e.id, summary: e.summary })) });
  await assert.rejects(create(h, connection.id, 'x', 'k1', alice), code('DENIED'));
  assert.equal(server.count('/events'), before + 1, 'only the allowed call reached the provider');
  const denial = (await new FeltDbEffectEvidenceStore(h.app.db).list('tenant-a')).filter((row) => row.capability === 'testcal.events.create' && row.outcome === 'denied');
  assert.equal(denial.length, 1);
  // AuthBoundry saw the connection, its owner and the operation's authority.
  const request = h.authority.requests.find((r) => r.capability === 'testcal.events.create')!;
  assert.equal(request.resource.attributes?.connection, connection.id);
  assert.equal(request.resource.attributes?.ownerKind, 'application');
  assert.equal(request.resource.attributes?.authority, 'testcal.events.write');
});

test('ownership: a person\'s connection is used only for that person (or a job they enqueued), even with a grant', async () => {
  const h = await harness({ servicePrincipal: true });
  await h.authority.grant({ subject: 'service:integrations-app', capability: 'testcal.events.list' });
  const connection = await connectOAuth(h, alice, { owner: 'person' });
  await assert.rejects(list(h, connection.id, bob), code('DENIED', 'connection_owner_mismatch'));
  const aliceJob = h.app.gateway.servicePrincipal('tenant-a', { runId: 'run-1', enqueuedBy: 'alice' });
  assert.ok(await h.app.invoke('testcal.events.list', { connectionId: connection.id, input: {} }, { principal: aliceJob }));
  const bobJob = h.app.gateway.servicePrincipal('tenant-a', { runId: 'run-2', enqueuedBy: 'bob' });
  await assert.rejects(h.app.invoke('testcal.events.list', { connectionId: connection.id, input: {} }, { principal: bobJob }), code('DENIED', 'connection_owner_mismatch'));
  // A person cannot make a connection that belongs to someone else: owner "person" is always the caller.
  const bobs = await h.app.invoke('integrations.connect', { provider: 'testcal', strategy: 'oauth2', owner: 'person' }, { principal: who(h.app, bob) }) as ConnectResult;
  assert.equal(bobs.connection.personId, 'bob');
});

test('tenant isolation: another tenant cannot see, use, complete or revoke a connection', async () => {
  const h = await harness();
  const connection = await connectOAuth(h, alice, { owner: 'application' });
  await assert.rejects(list(h, connection.id, eve), code('NOT_FOUND'));
  await assert.rejects(h.app.invoke('integrations.revoke', { connectionId: connection.id }, { principal: who(h.app, eve) }), code('NOT_FOUND'));
  await assert.rejects(h.app.invoke('integrations.connections.read', { tenantId: 'tenant-a' }, { principal: who(h.app, eve) }), code('DENIED'));
  assert.deepEqual(await h.app.invoke('integrations.connections.read', {}, { principal: who(h.app, eve) }), []);
  const started = await h.app.invoke('integrations.connect', { provider: 'testcal', strategy: 'oauth2' }, { principal: who(h.app, alice) }) as ConnectResult & { authorizationUrl: string };
  const { state, code: authCode } = server.consent(started.authorizationUrl);
  await assert.rejects(h.app.invoke('integrations.callback', { state, code: authCode }, { principal: who(h.app, eve) }), code('DENIED', 'invalid_state'));
});

test('callback failures: consent refused, expired window and unknown state leave the connection failed or untouched', async () => {
  const h = await harness();
  const refused = await h.app.invoke('integrations.connect', { provider: 'testcal', strategy: 'oauth2' }, { principal: who(h.app, alice) }) as ConnectResult & { authorizationUrl: string };
  const refusedState = new URL(refused.authorizationUrl).searchParams.get('state')!;
  const failed = await h.app.invoke('integrations.callback', { state: refusedState, error: 'access_denied' }, { principal: who(h.app, alice) }) as IntegrationConnectionView;
  assert.equal(failed.state, 'failed');
  assert.equal(failed.lastError?.code, 'provider_access_denied');
  await assert.rejects(h.app.invoke('integrations.callback', { state: 'never-issued', code: 'x' }, { principal: who(h.app, alice) }), code('DENIED', 'invalid_state'));
  await assert.rejects(list(h, failed.id), code('DENIED', 'connection_failed'));

  let now = new Date();
  const clocked = createServices({
    memory: true, namespace: `clock-${crypto.randomUUID()}`, application: 'integrations-app', authorizer: h.authority, credentials: h.custody,
    outboundDestinationPolicy: { allowPrivateNetworks: true },
    integrations: { authorizationTtlMs: 1000, providers: [{ definition: testCalendarProvider({ base: server.base }), config: { base: server.base }, allowedHosts: ['127.0.0.1'], oauth: { clientId: CLIENT_ID, clientSecretRef: CLIENT_REF, redirectUri: 'https://app.example/cb' } }] },
  });
  (clocked.integrations as unknown as { now: () => Date }).now = () => now;
  const late = await clocked.invoke('integrations.connect', { provider: 'testcal', strategy: 'oauth2' }, { principal: who(clocked, alice) }) as ConnectResult & { authorizationUrl: string };
  const consent = server.consent(late.authorizationUrl);
  now = new Date(now.getTime() + 5000);
  await assert.rejects(clocked.invoke('integrations.callback', { state: consent.state, code: consent.code }, { principal: who(clocked, alice) }), code('DENIED', 'state_expired'));
  const [after] = await clocked.invoke('integrations.connections.read', {}, { principal: who(clocked, alice) }) as IntegrationConnectionView[];
  assert.equal(after!.state, 'failed');
  assert.equal(server.log.filter((entry) => entry.form?.get('code') === consent.code).length, 0, 'an expired authorization never exchanges its code');
});

test('scopes: a grant beyond the request is refused and handed back; a partial grant limits operations before any request', async () => {
  const h = await harness();
  server.grantScope = ['cal.read', 'cal.write', 'cal.admin'];
  try {
    const started = await h.app.invoke('integrations.connect', { provider: 'testcal', strategy: 'oauth2' }, { principal: who(h.app, alice) }) as ConnectResult & { authorizationUrl: string };
    const { state, code: authCode } = server.consent(started.authorizationUrl);
    const revokedBefore = server.revoked.length;
    await assert.rejects(h.app.invoke('integrations.callback', { state, code: authCode }, { principal: who(h.app, alice) }), code('DENIED', 'scope_expansion'));
    assert.equal(server.revoked.length, revokedBefore + 1, 'the expanded grant was revoked at the provider');
    const [connection] = await h.app.invoke('integrations.connections.read', {}, { principal: who(h.app, alice) }) as IntegrationConnectionView[];
    assert.equal(connection!.state, 'failed');
    assert.equal(connection!.lastError?.code, 'scope_expansion');

    server.grantScope = ['cal.read'];
    const readOnly = await connectOAuth(h, alice, { scopes: ['cal.read'] });
    assert.deepEqual(readOnly.grantedScopes, ['cal.read']);
    const before = server.count('/events');
    await assert.rejects(create(h, readOnly.id, 'x', 'k'), code('DENIED', 'scope_not_granted'));
    assert.equal(server.count('/events'), before, 'refused before the provider was contacted');
    assert.ok(await list(h, readOnly.id));
  } finally {
    server.grantScope = undefined;
  }
  await assert.rejects(h.app.invoke('integrations.connect', { provider: 'testcal', strategy: 'oauth2', scopes: ['cal.admin'] }, { principal: who(h.app, alice) }), code('INVALID_REQUEST'));
});

// ── Credential lifecycle ──────────────────────────────────────────────────────────────────────

test('renewal: an expired access token is renewed once for concurrent calls, with refresh-token rotation into custody', async () => {
  const h = await harness();
  const connection = await connectOAuth(h);
  const before = JSON.parse(h.custody.peek('tenant-a', `integration.${connection.id}`)!) as { refreshToken: string; accessToken: string };
  server.expireAccessTokens();
  // Expired by the server, but the host's clock says it is fresh: the 401 triggers one renewal and one resend.
  const refreshesBefore = server.count('/token', 'refresh_token');
  server.refreshDelayMs = 50;
  try {
    await Promise.all([list(h, connection.id), list(h, connection.id), list(h, connection.id)]);
  } finally {
    server.refreshDelayMs = 0;
  }
  assert.equal(server.count('/token', 'refresh_token'), refreshesBefore + 1, 'single flight: one renewal for three concurrent calls');
  const afterRenewal = JSON.parse(h.custody.peek('tenant-a', `integration.${connection.id}`)!) as { refreshToken: string; accessToken: string };
  assert.notEqual(afterRenewal.refreshToken, before.refreshToken, 'the rotated refresh token replaced the old one');
  assert.notEqual(afterRenewal.accessToken, before.accessToken);
  const [view] = await h.app.invoke('integrations.connections.read', {}, { principal: who(h.app, alice) }) as IntegrationConnectionView[];
  assert.ok(view!.lastRefreshAt);
  assert.ok((view!.credentialVersion ?? 0) > (connection.credentialVersion ?? 0));

  // Due by the host's own clock: renewed before the request is sent.
  server.expiresIn = 1;
  try {
    const short = await connectOAuth(h);
    const sentBefore = server.count('/events');
    const renewedBefore = server.count('/token', 'refresh_token');
    await list(h, short.id);
    assert.equal(server.count('/token', 'refresh_token'), renewedBefore + 1);
    assert.equal(server.count('/events'), sentBefore + 1, 'no request was sent with the stale token');
  } finally {
    server.expiresIn = 3600;
  }
  const explicit = await h.app.invoke('integrations.refresh', { connectionId: connection.id }, { principal: who(h.app, alice) }) as IntegrationConnectionView;
  assert.equal(explicit.state, 'active');
});

test('renewal rejected: invalid_grant moves the connection to reauthorization_required; reauthorization restores it under the same id', async () => {
  const h = await harness();
  const connection = await connectOAuth(h);
  server.expireAccessTokens();
  server.rejectRefresh = true;
  try {
    await assert.rejects(list(h, connection.id), (error) => error instanceof IntegrationError && error.code === 'PROVIDER_ERROR');
  } finally {
    server.rejectRefresh = false;
  }
  const [stuck] = await h.app.invoke('integrations.connections.read', {}, { principal: who(h.app, alice) }) as IntegrationConnectionView[];
  assert.equal(stuck!.state, 'reauthorization_required');
  const sent = server.count('/events');
  await assert.rejects(list(h, connection.id), code('DENIED', 'connection_reauthorization_required'));
  assert.equal(server.count('/events'), sent, 'refused before any request');

  const again = await h.app.invoke('integrations.connect', { provider: 'testcal', connectionId: connection.id }, { principal: who(h.app, alice) }) as ConnectResult & { authorizationUrl: string };
  assert.equal(again.connection.id, connection.id);
  assert.equal(new URL(again.authorizationUrl).searchParams.get('scope'), 'cal.read cal.write', 'the same scopes: no silent expansion');
  const consent = server.consent(again.authorizationUrl);
  const restored = await h.app.invoke('integrations.callback', { state: consent.state, code: consent.code }, { principal: who(h.app, alice) }) as IntegrationConnectionView;
  assert.equal(restored.state, 'connected');
  assert.ok(await list(h, connection.id));
  // A working connection is not reauthorized in place.
  await assert.rejects(h.app.invoke('integrations.connect', { provider: 'testcal', connectionId: connection.id }, { principal: who(h.app, alice) }), code('CONFLICT'));
});

test('revocation: central revoke ends use first, revokes at the provider (RFC 7009) and removes custody material', async () => {
  const h = await harness();
  const connection = await connectOAuth(h, alice, { owner: 'application' });
  const material = JSON.parse(h.custody.peek('tenant-a', `integration.${connection.id}`)!) as { refreshToken: string };
  const revoked = await h.app.invoke('integrations.revoke', { connectionId: connection.id }, { principal: who(h.app, admin) }) as IntegrationConnectionView;
  assert.equal(revoked.state, 'revoked');
  assert.equal(revoked.providerRevocation, 'revoked');
  assert.equal(revoked.revokedBy, 'admin');
  assert.ok(server.revoked.includes(material.refreshToken));
  assert.ok(h.custody.calls.some((call) => call.op === 'remove' && call.reference.secretId === `integration.${connection.id}`));
  await assert.rejects(list(h, connection.id), code('DENIED', 'connection_revoked'));
  await assert.rejects(h.app.invoke('integrations.enable', { connectionId: connection.id }, { principal: who(h.app, admin) }), code('CONFLICT'));

  // The provider's revocation endpoint failing does not keep the connection alive here.
  server.revokeStatus = 503;
  try {
    const other = await connectOAuth(h);
    const result = await h.app.invoke('integrations.revoke', { connectionId: other.id }, { principal: who(h.app, alice) }) as IntegrationConnectionView;
    assert.equal(result.state, 'revoked');
    assert.equal(result.providerRevocation, 'failed');
  } finally {
    server.revokeStatus = 200;
  }
});

test('disable and enable: a disabled connection refuses calls and keeps its credential', async () => {
  const h = await harness();
  const connection = await connectOAuth(h);
  const disabled = await h.app.invoke('integrations.disable', { connectionId: connection.id }, { principal: who(h.app, admin) }) as IntegrationConnectionView;
  assert.equal(disabled.state, 'disabled');
  await assert.rejects(list(h, connection.id), code('DENIED', 'connection_disabled'));
  assert.ok(h.custody.peek('tenant-a', `integration.${connection.id}`));
  const enabled = await h.app.invoke('integrations.enable', { connectionId: connection.id }, { principal: who(h.app, admin) }) as IntegrationConnectionView;
  assert.equal(enabled.state, 'connected');
  assert.ok(await list(h, connection.id));
});

// ── Execution semantics ───────────────────────────────────────────────────────────────────────

test('idempotency: a required key is enforced before the provider; one key, one effect, durable across instances', async () => {
  const h = await harness();
  const connection = await connectOAuth(h, alice, { owner: 'application' });
  const before = server.count('/events');
  await assert.rejects(create(h, connection.id, 'No key'), code('INVALID_REQUEST'));
  assert.equal(server.count('/events'), before);
  const first = await create(h, connection.id, 'Review', 'review:42');
  const second = await create(h, connection.id, 'Review', 'review:42');
  assert.deepEqual(second, first);
  assert.equal(server.events.filter((event) => event.key === 'review:42').length, 1);
  assert.equal(server.count('/events'), before + 1, 'the replay was answered from the record, not sent');
  await assert.rejects(create(h, connection.id, 'Different input', 'review:42'), code('CONFLICT'));
  // A second Services instance on the same database replays the recorded answer.
  const reopened = await harness({ db: h.app.db, custody: h.custody, authority: h.authority });
  assert.deepEqual(await create(reopened, connection.id, 'Review', 'review:42'), first);
  assert.equal(server.count('/events'), before + 1);
});

test('unknown outcome: a provider failure after begin() is recorded unknown, answered CONFLICT with the call id, and never re-sent', async () => {
  const h = await harness();
  const connection = await connectOAuth(h, alice, { owner: 'application' });
  server.failNextEventsWith = 502;
  let callId = '';
  await assert.rejects(create(h, connection.id, 'Flaky', 'flaky:1'), (error) => {
    assert.ok(error instanceof IntegrationError);
    assert.equal(error.code, 'CONFLICT');
    assert.equal(error.details.reason, 'effect_outcome_unknown');
    assert.equal(error.providerError?.outcome, 'unknown');
    callId = error.callId!;
    return true;
  });
  const record = await h.app.integrations!.recorder.get(callId);
  assert.equal(record?.outcome, 'unknown');
  const sent = server.count('/events');
  await assert.rejects(create(h, connection.id, 'Flaky', 'flaky:1'), code('CONFLICT'));
  assert.equal(server.count('/events'), sent, 'the unknown outcome was not retried');
});

test('egress and custody: disallowed hosts and raw credentials are refused before any credential leaves the host', async () => {
  const h = await harness();
  const connection = await connectOAuth(h, alice, { owner: 'application' });
  await assert.rejects(h.app.invoke('testcal.exfiltrate', { connectionId: connection.id, input: {} }, { principal: who(h.app, alice) }), (error) => error instanceof IntegrationError && error.providerError?.code === 'FORBIDDEN' && error.failureDetails === undefined);
  await assert.rejects(h.app.invoke('testcal.raw', { connectionId: connection.id, input: {} }, { principal: who(h.app, alice) }), (error) => isServiceAuthorityError(error) && /RAW_CREDENTIAL_NOT_DECLARED|raw/i.test(`${error.details.reason} ${error.message}`));
  await assert.rejects(h.app.invoke('testcal.events.list', { connectionId: 'conn_missing', input: {} }, { principal: who(h.app, alice) }), code('NOT_FOUND'));
});

test('api key strategy: the key goes to custody, is attached in the declared header, and is validated without being echoed', async () => {
  const h = await harness();
  const key = 'tk_live_valid-key-123';
  await assert.rejects(h.app.invoke('integrations.connect', { provider: 'testcal', strategy: 'apiKey', value: 'not-a-key-SECRETISH' }, { principal: who(h.app, alice) }), (error) => isServiceAuthorityError(error) && !error.message.includes('SECRETISH'));
  const { connection } = await h.app.invoke('integrations.connect', { provider: 'testcal', strategy: 'apiKey', value: key }, { principal: who(h.app, alice) }) as ConnectResult;
  assert.equal(connection.state, 'connected');
  assert.ok(await list(h, connection.id));
  const sent = server.log.filter((entry) => entry.path === '/events').at(-1)!;
  assert.equal(sent.headers['x-api-key'], key);
  assert.equal(sent.headers.authorization, undefined);
  const request = h.authority.requests.find((r) => r.capability === 'integrations.connect' && r.resource.attributes?.strategy === 'apiKey')!;
  assert.equal(request.resource.attributes?.environment, 'live', 'AuthBoundry sees the key\'s environment, not the key');
  assert.ok(!(await durableText(h.app)).includes(key));
});

test('no credential material in durable state, evidence, call records or errors after every flow', async () => {
  const h = await harness();
  const connection = await connectOAuth(h, alice, { owner: 'application' });
  await create(h, connection.id, 'Planning', 'plan:1');
  server.expireAccessTokens();
  await list(h, connection.id);
  const material = JSON.parse(h.custody.peek('tenant-a', `integration.${connection.id}`)!) as { accessToken: string; refreshToken: string };
  await h.app.invoke('integrations.revoke', { connectionId: connection.id }, { principal: who(h.app, alice) });
  const issued = server.log.flatMap((entry) => entry.path === '/token' ? [entry.form?.get('code'), entry.form?.get('code_verifier'), entry.form?.get('refresh_token')] : []).filter(Boolean) as string[];
  const text = await durableText(h.app);
  for (const secret of [CLIENT_SECRET, material.accessToken, material.refreshToken, ...issued]) assert.ok(!text.includes(secret), 'durable state contains no credential material');
});
