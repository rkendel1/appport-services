/**
 * Google Calendar (providers/google-calendar) hosted by AppPort Services: the real provider package, run through the
 * integration host (OAuth 2.0 + PKCE, custody, AuthBoundry authorization, egress, evidence) and inbound webhooks,
 * against the package's Google simulator over loopback HTTP.
 *
 * Simulated, not verified against Google: no Google endpoint is contacted. What these tests prove is that Services
 * and the provider compose correctly under the behavior the simulator models (see its header for what that is).
 */
import assert from 'node:assert/strict';
import { after, before, test } from 'node:test';

import { createServices, isServiceAuthorityError, type AppPortServices, type ConnectResult, type IntegrationConnectionView, type PrincipalClaims } from '../src/index.js';
import { channelIdFor, channelToken, createGoogleCalendarProvider, eventIdFor, GOOGLE_AUTHORIZATION_PARAMETERS, SCOPES } from '../providers/google-calendar/src/index.js';
import { GoogleSimulator } from '../providers/google-calendar/src/testing/simulator.js';
import { TestAuthority } from './support/authority.js';
import { MemoryCustody } from './support/custody.js';

const alice: PrincipalClaims = { principalId: 'alice', principalType: 'host_session', tenantId: 'tenant-a' };
const bob: PrincipalClaims = { principalId: 'bob', principalType: 'host_session', tenantId: 'tenant-a' };
const CLIENT_REF = 'credential-ref:google-oauth-client' as const;
const SIGNING_REF = 'credential-ref:googlecalendar-push-signing' as const;
const SIGNING_SECRET = 'googlecalendar-push-signing-secret-0123456789';
const MANAGEMENT = ['integrations.providers.read', 'integrations.connections.read', 'integrations.connect', 'integrations.callback', 'integrations.refresh', 'integrations.revoke', 'integrations.calls.read'];
const OPERATIONS = ['calendars.list', 'events.list', 'events.get', 'events.create', 'events.update', 'events.delete', 'freebusy.query', 'events.watch', 'channels.stop'].map((name) => `googlecalendar.${name}`);
const WEBHOOKS = ['webhooks.integrations.register', 'webhooks.receive'];

let google: GoogleSimulator;
before(async () => {
  google = new GoogleSimulator();
  await google.listen();
});
after(async () => { await google.close(); });

async function services(grants: Record<string, readonly string[]> = { alice: [...MANAGEMENT, ...OPERATIONS, ...WEBHOOKS], bob: [...MANAGEMENT, ...OPERATIONS], 'integration:googlecalendar': ['webhooks.receive'] }) {
  const authority = new TestAuthority();
  for (const [subject, capabilities] of Object.entries(grants)) for (const capability of capabilities) await authority.grant({ subject, capability });
  const custody = new MemoryCustody();
  await custody.store({ reference: { secretId: 'google-oauth-client', tenantId: 'tenant-a' }, value: google.clientSecret, context: { tenantId: 'tenant-a', principalId: 'host', purpose: 'seed', authorizationRef: 'seed' } });
  await custody.store({ reference: { secretId: 'googlecalendar-push-signing', tenantId: 'tenant-a' }, value: SIGNING_SECRET, context: { tenantId: 'tenant-a', principalId: 'host', purpose: 'seed', authorizationRef: 'seed' } });
  const app = createServices({
    memory: true,
    namespace: `gcal-${crypto.randomUUID()}`,
    application: 'calendar-app',
    authorizer: authority,
    credentials: custody,
    // The simulator listens on loopback; production keeps the default (private networks refused).
    outboundDestinationPolicy: { allowPrivateNetworks: true },
    integrations: {
      providers: [{
        definition: createGoogleCalendarProvider({ oauth: google.oauth }),
        config: { apiBase: google.origin },
        allowedHosts: ['127.0.0.1'],
        oauth: { clientId: google.clientId, clientSecretRef: CLIENT_REF, redirectUri: 'https://calendar-app.example/integrations/callback', authorizationParameters: { ...GOOGLE_AUTHORIZATION_PARAMETERS } },
      }],
    },
  });
  return { app, authority, custody };
}

const who = (app: AppPortServices, claims: PrincipalClaims) => app.identify(claims)!;
const code = (expected: string, reason?: string) => (error: unknown) => isServiceAuthorityError(error) && error.code === expected && (reason === undefined || error.details.reason === reason);
const timed = (hour: number) => ({ dateTime: `2026-12-10T${String(hour).padStart(2, '0')}:00:00Z` });

async function connect(app: AppPortServices, claims = alice, options: { grant?: readonly string[]; scopes?: readonly string[] } = {}): Promise<IntegrationConnectionView> {
  const started = await app.invoke('integrations.connect', { provider: 'googlecalendar', strategy: 'oauth2', ...(options.scopes ? { scopes: options.scopes } : {}) }, { principal: who(app, claims) }) as ConnectResult & { authorizationUrl: string };
  const url = new URL(started.authorizationUrl);
  assert.equal(url.searchParams.get('access_type'), 'offline');
  assert.equal(url.searchParams.get('code_challenge_method'), 'S256');
  const { code: authCode, state } = google.consent(started.authorizationUrl, options.grant ? { grant: options.grant } : {});
  return app.invoke('integrations.callback', { state, code: authCode }, { principal: who(app, claims) }) as Promise<IntegrationConnectionView>;
}

const call = <T = any>(app: AppPortServices, capability: string, connectionId: string, input: unknown, options: { idempotencyKey?: string; claims?: PrincipalClaims } = {}) =>
  app.invoke(`googlecalendar.${capability}`, { connectionId, input, ...(options.idempotencyKey ? { idempotencyKey: options.idempotencyKey } : {}) }, { principal: who(app, options.claims ?? alice) }) as Promise<T>;

test('connect a Google account (PKCE, offline access), then create, list and read events through the gateway', async () => {
  const { app } = await services();
  const connection = await connect(app);
  assert.equal(connection.state, 'connected');
  assert.deepEqual([...connection.grantedScopes].sort(), [SCOPES.events, SCOPES.readonly].sort());
  assert.equal(connection.refreshable, true);

  const created = await call(app, 'events.create', connection.id, { calendarId: 'primary', reference: 'booking-1', summary: 'Consultation', start: timed(9), end: timed(10) }, { idempotencyKey: 'booking-1' });
  assert.equal(created.id, eventIdFor('primary', 'booking-1'));
  const listed = await call(app, 'events.list', connection.id, { calendarId: 'primary', q: 'Consultation' });
  assert.ok(listed.items.some((event: { id: string }) => event.id === created.id));
  assert.equal(((await app.invoke('integrations.connections.read', { connectionId: connection.id }, { principal: who(app, alice) })) as IntegrationConnectionView).state, 'active');

  // The call record links the request, the connection and the outcome; no token appears in durable state.
  const calls = await app.invoke('integrations.calls.read', { connectionId: connection.id }, { principal: who(app, alice) }) as { capability: string; outcome?: string }[];
  assert.ok(calls.some((record) => record.capability === 'googlecalendar.events.create'));
  const operations = JSON.stringify(await app.db.exportOperations());
  assert.ok(!/ya29\.sim-|1\/\/rt-/.test(operations), 'no access or refresh token in FeltDB');
});

test('least privilege: a person who grants read-only can read, and writes are refused before any request to Google', async () => {
  const { app } = await services();
  const connection = await connect(app, alice, { grant: [SCOPES.readonly] });
  assert.deepEqual(connection.grantedScopes, [SCOPES.readonly]);
  const calendars = await call(app, 'calendars.list', connection.id, {});
  assert.ok(calendars.items.length >= 1);
  const before = google.requests.length;
  await assert.rejects(call(app, 'events.create', connection.id, { calendarId: 'primary', reference: 'r', summary: 'x', start: timed(9), end: timed(10) }, { idempotencyKey: 'ro' }), code('DENIED', 'scope_not_granted'));
  assert.equal(google.requests.length, before, 'refused before any request');
});

test('default deny and ownership: a grant for the capability is required, and a person cannot use another person\'s Google account', async () => {
  const { app } = await services({ alice: [...MANAGEMENT, ...OPERATIONS], bob: [...MANAGEMENT, 'googlecalendar.events.list'], 'integration:googlecalendar': [] });
  const connection = await connect(app);
  await assert.rejects(call(app, 'events.list', connection.id, { calendarId: 'primary' }, { claims: bob }), (error: unknown) => isServiceAuthorityError(error) && ['DENIED', 'NOT_FOUND'].includes(error.code));
  const bobs = await connect(app, bob);
  await assert.rejects(call(app, 'events.create', bobs.id, { calendarId: 'primary', reference: 'b', summary: 'b', start: timed(9), end: timed(10) }, { idempotencyKey: 'b', claims: bob }), code('DENIED'));
});

test('renewal: an expired access token is renewed with the refresh token Google keeps (no rotation); the call succeeds', async () => {
  const { app } = await services();
  const connection = await connect(app);
  const refreshes = () => google.count((r) => r.path === '/token');
  const before = refreshes();
  google.expireAccessTokens();
  const calendars = await call(app, 'calendars.list', connection.id, {});
  assert.ok(calendars.items.length >= 1);
  assert.equal(refreshes(), before + 1);
  // Google answered the refresh without a new refresh token: the host kept the old one, so a second renewal works.
  google.expireAccessTokens();
  await call(app, 'calendars.list', connection.id, {});
  assert.equal(refreshes(), before + 2);
});

test('a person removes access in their Google account: the next call needs reauthorization, which restores the same connection', async () => {
  const { app } = await services();
  const connection = await connect(app);
  google.revokeAllGrants();
  await assert.rejects(call(app, 'calendars.list', connection.id, {}), (error: unknown) => isServiceAuthorityError(error));
  const state = (await app.invoke('integrations.connections.read', { connectionId: connection.id }, { principal: who(app, alice) })) as IntegrationConnectionView;
  assert.equal(state.state, 'reauthorization_required');
  const started = await app.invoke('integrations.connect', { provider: 'googlecalendar', strategy: 'oauth2', connectionId: connection.id }, { principal: who(app, alice) }) as ConnectResult & { authorizationUrl: string };
  const { code: authCode, state: oauthState } = google.consent(started.authorizationUrl);
  const restored = await app.invoke('integrations.callback', { state: oauthState, code: authCode }, { principal: who(app, alice) }) as IntegrationConnectionView;
  assert.deepEqual([restored.id, restored.state], [connection.id, 'connected']);
  await call(app, 'calendars.list', connection.id, {});
});

test('central revocation: the grant is revoked at Google and the connection refuses every later call', async () => {
  const { app } = await services();
  const connection = await connect(app);
  const revoked = await app.invoke('integrations.revoke', { connectionId: connection.id }, { principal: who(app, alice) }) as IntegrationConnectionView;
  assert.deepEqual([revoked.state, revoked.providerRevocation], ['revoked', 'revoked']);
  assert.equal(google.count((r) => r.path === '/revoke' && r.status === 200), google.count((r) => r.path === '/revoke'));
  await assert.rejects(call(app, 'calendars.list', connection.id, {}), (error: unknown) => isServiceAuthorityError(error));
});

test('push: watch opens a channel whose token the host derives from the integration signing secret; Services accepts the notification once', async () => {
  const { app } = await services();
  const connection = await connect(app);
  const integration = await app.webhooks.registerIntegration({ provider: 'googlecalendar', signingCredentialRef: SIGNING_REF }, who(app, alice));
  const seen: unknown[] = [];
  app.webhooks.registerInboundHandler('googlecalendar', async ({ event }) => { seen.push(event); return 'synced'; });
  const key = 'watch-primary-1';
  const channelId = channelIdFor('primary', key);
  const watch = await call(app, 'events.watch', connection.id, { calendarId: 'primary', address: `https://calendar-app.example/webhooks/${integration.id}`, channelToken: channelToken(SIGNING_SECRET, channelId), ttlSeconds: 3600 }, { idempotencyKey: key });
  assert.equal(watch.channelId, channelId);

  const headers = google.notification(channelId, 'exists', 7);
  const accepted = await app.webhooks.receiveWebhook({ integrationId: integration.id, rawBody: '', headers });
  assert.deepEqual([accepted.accepted, accepted.eventId], [true, `googlecalendar:${channelId}:7`]);
  assert.equal(seen.length, 1);
  await assert.rejects(app.webhooks.receiveWebhook({ integrationId: integration.id, rawBody: '', headers }), code('DENIED', 'replayed'));
  // A forged token (wrong secret) is refused.
  await assert.rejects(app.webhooks.receiveWebhook({ integrationId: integration.id, rawBody: '', headers: { ...headers, 'x-goog-message-number': '8', 'x-goog-channel-token': channelToken('not-the-secret-0123456789', channelId) } }), (error: unknown) => isServiceAuthorityError(error) && error.code === 'DENIED');
  assert.equal(seen.length, 1);
  await call(app, 'channels.stop', connection.id, { channelId, resourceId: watch.resourceId }, { idempotencyKey: 'stop-1' });
  assert.equal(google.channel(channelId)?.stopped, true);
});
