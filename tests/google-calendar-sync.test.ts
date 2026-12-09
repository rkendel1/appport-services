/**
 * Google Calendar on the shared calendar sync engine: the same subscriptions, jobs, normalized events and evidence as
 * Microsoft (tests/microsoft-calendar-host.test.ts), through Google's own mechanisms (sync tokens, push channels with
 * an HMAC channel token, re-watch instead of renewal). Against the package's Google simulator over loopback HTTP:
 * simulated, not verified against Google.
 */
import assert from 'node:assert/strict';
import { after, test } from 'node:test';

import { createServices, isServiceAuthorityError, type AppPortServices, type ConnectResult, type IntegrationConnectionView, type PrincipalClaims } from '../src/index.js';
import { channelToken, createGoogleCalendarProvider, GOOGLE_AUTHORIZATION_PARAMETERS, googleCalendarSync } from '../providers/google-calendar/src/index.js';
import { GoogleSimulator } from '../providers/google-calendar/src/testing/simulator.js';
import { TestAuthority } from './support/authority.js';
import { MemoryCustody } from './support/custody.js';

const alice: PrincipalClaims = { principalId: 'alice', principalType: 'host_session', tenantId: 'tenant-a' };
const SERVICE = 'service:calendar-app';
const CLIENT_REF = 'credential-ref:google-oauth-client' as const;
const SIGNING_REF = 'credential-ref:googlecalendar-push-signing' as const;
const SIGNING_SECRET = 'googlecalendar-push-signing-secret-0123456789';
const MANAGEMENT = ['integrations.connections.read', 'integrations.connect', 'integrations.callback', 'integrations.revoke', 'integrations.calls.read'];
const SYNC = ['integrations.subscriptions.create', 'integrations.subscriptions.read', 'integrations.subscriptions.delete', 'integrations.sync.run', 'integrations.events.read'];
const OPERATIONS = ['calendars.list', 'events.list', 'events.get', 'events.create', 'events.update', 'events.delete', 'freebusy.query', 'events.watch', 'channels.stop'].map((name) => `googlecalendar.${name}`);
const DAY = 86_400_000;

let google: GoogleSimulator;
let clock = Date.now();
const simulators: GoogleSimulator[] = [];
after(async () => { for (const simulator of simulators) await simulator.close(); });

async function services() {
  clock = Date.now();
  google = new GoogleSimulator({ now: () => clock });
  await google.listen();
  simulators.push(google);
  const authority = new TestAuthority();
  const grants: Record<string, readonly string[]> = {
    alice: [...MANAGEMENT, ...SYNC, ...OPERATIONS, 'webhooks.integrations.register'],
    [SERVICE]: ['integrations.sync.run', 'integrations.subscriptions.maintain', ...OPERATIONS],
    'integration:googlecalendar': ['webhooks.receive'],
  };
  for (const [subject, capabilities] of Object.entries(grants)) for (const capability of capabilities) await authority.grant({ subject, capability });
  const custody = new MemoryCustody();
  await custody.store({ reference: { secretId: 'google-oauth-client', tenantId: 'tenant-a' }, value: google.clientSecret, context: { tenantId: 'tenant-a', principalId: 'host', purpose: 'seed', authorizationRef: 'seed' } });
  await custody.store({ reference: { secretId: 'googlecalendar-push-signing', tenantId: 'tenant-a' }, value: SIGNING_SECRET, context: { tenantId: 'tenant-a', principalId: 'host', purpose: 'seed', authorizationRef: 'seed' } });
  const app = createServices({
    memory: true,
    namespace: `gsync-${crypto.randomUUID()}`,
    application: 'calendar-app',
    authorizer: authority,
    credentials: custody,
    servicePrincipal: { principalId: SERVICE },
    outboundDestinationPolicy: { allowPrivateNetworks: true },
    integrations: {
      now: () => new Date(clock),
      providers: [{
        definition: createGoogleCalendarProvider({ oauth: google.oauth }),
        config: { apiBase: google.origin },
        allowedHosts: ['127.0.0.1'],
        oauth: { clientId: google.clientId, clientSecretRef: CLIENT_REF, redirectUri: 'https://calendar-app.example/integrations/callback', authorizationParameters: { ...GOOGLE_AUTHORIZATION_PARAMETERS } },
        sync: googleCalendarSync,
      }],
    },
  });
  return { app };
}

const who = (app: AppPortServices, claims: PrincipalClaims) => app.identify(claims)!;
const timed = (hour: number, days = 1) => ({ dateTime: new Date(Math.floor(clock / DAY) * DAY + days * DAY + hour * 3_600_000).toISOString() });

async function connect(app: AppPortServices): Promise<IntegrationConnectionView> {
  const started = await app.invoke('integrations.connect', { provider: 'googlecalendar', strategy: 'oauth2' }, { principal: who(app, alice) }) as ConnectResult & { authorizationUrl: string };
  const { code, state } = google.consent(started.authorizationUrl);
  return app.invoke('integrations.callback', { state, code }, { principal: who(app, alice) }) as Promise<IntegrationConnectionView>;
}

const call = <T = any>(app: AppPortServices, capability: string, connectionId: string, input: unknown, idempotencyKey?: string) =>
  app.invoke(`googlecalendar.${capability}`, { connectionId, input, ...(idempotencyKey ? { idempotencyKey } : {}) }, { principal: who(app, alice) }) as Promise<T>;

async function drain(app: AppPortServices): Promise<void> {
  for (let round = 0; round < 20; round += 1) {
    const due = await app.jobs.listDueJobs('tenant-a');
    if (!due.length) return;
    for (const job of due) await app.jobs.executeJob('tenant-a', job.id, 'test-worker');
  }
}

async function maintainNow(app: AppPortServices): Promise<void> {
  for (const job of await app.jobs.listJobs('tenant-a')) {
    if (job.type === 'appport.integrations.maintain' && (job.status === 'scheduled' || job.status === 'pending')) await app.jobs.executeJob('tenant-a', job.id, 'test-worker');
  }
}

const events = async (app: AppPortServices, subscriptionId: string, after = 0) =>
  (await app.invoke('integrations.events.read', { subscriptionId, after }, { principal: who(app, alice) })) as { events: any[]; next: number };
const read = async (app: AppPortServices, subscriptionId: string) =>
  (await app.invoke('integrations.subscriptions.read', { subscriptionId }, { principal: who(app, alice) })) as any;

test('Google on the shared sync engine: watch with a host-derived channel token, initial sync, push-driven incremental sync, normalized events, removals, forged tokens refused', async () => {
  const { app } = await services();
  const connection = await connect(app);
  const seed = await call(app, 'events.create', connection.id, { calendarId: 'primary', reference: 'seed', summary: 'Seed', start: timed(9), end: timed(10) }, 'seed');
  const integration = await app.webhooks.registerIntegration({ provider: 'googlecalendar', signingCredentialRef: SIGNING_REF }, who(app, alice));
  // The host owns the inbound handler of a provider it syncs: an application cannot replace it silently.
  assert.throws(() => app.webhooks.registerInboundHandler('googlecalendar', async () => 'mine'));
  const subscription = await app.invoke('integrations.subscriptions.create', { connectionId: connection.id, calendarId: 'primary', inboundIntegrationId: integration.id, address: `https://calendar-app.example/webhooks/${integration.id}` }, { principal: who(app, alice) }) as any;
  assert.equal(subscription.state, 'active');
  const channel = google.channel(subscription.externalId)!;
  assert.equal(channel.token, channelToken(SIGNING_SECRET, subscription.externalId), 'the channel token is derived from the integration secret, inside custody');
  await drain(app);
  let page = await events(app, subscription.id);
  assert.deepEqual(page.events.map((e) => [e.event.provider, e.event.externalId, e.event.start.kind]), [['googlecalendar', seed.id, 'instant']]);

  await call(app, 'events.update', connection.id, { calendarId: 'primary', eventId: seed.id, summary: 'Seed (moved)' }, 'move');
  const accepted = await app.webhooks.receiveWebhook({ integrationId: integration.id, rawBody: '', headers: google.notification(subscription.externalId, 'exists', 2) });
  assert.deepEqual(accepted.result, { routed: 1, ignored: [] });
  await drain(app);
  page = await events(app, subscription.id, page.next);
  assert.deepEqual(page.events.map((e) => e.event.title), ['Seed (moved)']);

  await assert.rejects(app.webhooks.receiveWebhook({ integrationId: integration.id, rawBody: '', headers: { ...google.notification(subscription.externalId, 'exists', 3), 'x-goog-channel-token': channelToken('attacker-secret-0123456789', subscription.externalId) } }), (error: unknown) => isServiceAuthorityError(error) && error.code === 'DENIED');

  await call(app, 'events.delete', connection.id, { calendarId: 'primary', eventId: seed.id }, 'del');
  await app.webhooks.receiveWebhook({ integrationId: integration.id, rawBody: '', headers: google.notification(subscription.externalId, 'exists', 4) });
  await drain(app);
  page = await events(app, subscription.id, page.next);
  assert.deepEqual(page.events.map((e) => [e.type, e.event.externalId, e.event.source]), [['calendar.event.removed', seed.id, null]]);
});

test('Google channel renewal: channels cannot be extended, so the host watches anew before expiry and stops the old channel; missed pushes are reconciled; an expired sync token resyncs without duplicates', async () => {
  const { app } = await services();
  const connection = await connect(app);
  const integration = await app.webhooks.registerIntegration({ provider: 'googlecalendar', signingCredentialRef: SIGNING_REF }, who(app, alice));
  const subscription = await app.invoke('integrations.subscriptions.create', { connectionId: connection.id, calendarId: 'primary', inboundIntegrationId: integration.id, address: `https://calendar-app.example/webhooks/${integration.id}` }, { principal: who(app, alice) }) as any;
  await drain(app);

  // A change whose push never arrives: the reconciliation timer catches it.
  const lost = await call(app, 'events.create', connection.id, { calendarId: 'primary', reference: 'lost', summary: 'Lost', start: timed(11), end: timed(12) }, 'lost');
  clock += 7 * 3_600_000;
  await maintainNow(app);
  await drain(app);
  assert.deepEqual((await events(app, subscription.id)).events.map((e) => e.event.externalId), [lost.id]);

  // Near expiry: a new channel, the old one stopped.
  const old = subscription.externalId;
  clock = Date.parse(subscription.expiresAt) - 3_600_000;
  await maintainNow(app);
  const renewed = await read(app, subscription.id);
  assert.equal(renewed.state, 'active');
  assert.notEqual(renewed.externalId, old);
  assert.equal(google.channel(old)?.stopped, true, 'the old channel was stopped');
  assert.ok(google.channel(renewed.externalId) && !google.channel(renewed.externalId)!.stopped);
  assert.ok(Date.parse(renewed.expiresAt) > Date.parse(subscription.expiresAt));
  await drain(app);
  // A push on the replaced channel is ignored; one on the new channel routes.
  const stale = await app.webhooks.receiveWebhook({ integrationId: integration.id, rawBody: '', headers: google.notification(old, 'exists', 9) });
  assert.deepEqual(stale.result, { routed: 0, ignored: ['unknown_subscription'] });

  google.expireSyncTokens();
  const run = await app.invoke('integrations.sync.run', { subscriptionId: subscription.id }, { principal: who(app, alice) }) as { resynced: boolean; recorded: number; duplicates: number };
  assert.deepEqual([run.resynced, run.recorded, run.duplicates], [true, 0, 1]);

  // Revocation stops the channel at Google and the subscription locally.
  await app.invoke('integrations.revoke', { connectionId: connection.id }, { principal: who(app, alice) });
  assert.equal((await read(app, subscription.id)).state, 'stopped');
  assert.equal(google.channel(renewed.externalId)?.stopped, true);
});
