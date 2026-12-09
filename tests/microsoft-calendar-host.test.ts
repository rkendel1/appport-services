/**
 * Microsoft Outlook Calendar (providers/microsoft-calendar) hosted by AppPort Services: the real provider package, run
 * through the integration host (OAuth 2.0 + PKCE on a tenant-specific Microsoft identity platform authority, custody,
 * AuthBoundry authorization, egress, evidence), inbound webhooks and the calendar sync engine (subscriptions,
 * validation handshake, change and lifecycle notifications, delta sync, renewal, reconciliation, normalized events),
 * against the package's Graph simulator over loopback HTTP.
 *
 * Simulated, not verified against Microsoft: no Microsoft endpoint is contacted. What these tests prove is that
 * Services and the provider compose correctly under the behavior the simulator models (see its header).
 */
import assert from 'node:assert/strict';
import { after, test } from 'node:test';

import { createServices, isServiceAuthorityError, type AppPortServices, type ConnectResult, type IntegrationConnectionView, type PrincipalClaims } from '../src/index.js';
import { clientState, createMicrosoftCalendarProvider, MICROSOFT_ADDITIONAL_SCOPES, microsoftCalendarSync, PERMISSIONS } from '../providers/microsoft-calendar/src/index.js';
import { GraphSimulator } from '../providers/microsoft-calendar/src/testing/simulator.js';
import { TestAuthority } from './support/authority.js';
import { MemoryCustody } from './support/custody.js';

const TENANT_ID = '8eaef023-2b34-4da1-9baa-8bc8c9d6a490';
const alice: PrincipalClaims = { principalId: 'alice', principalType: 'host_session', tenantId: 'tenant-a' };
const bob: PrincipalClaims = { principalId: 'bob', principalType: 'host_session', tenantId: 'tenant-a' };
const mallory: PrincipalClaims = { principalId: 'mallory', principalType: 'host_session', tenantId: 'tenant-b' };
const SERVICE = 'service:calendar-app';
const CLIENT_REF = 'credential-ref:microsoft-oauth-client' as const;
const SIGNING_REF = 'credential-ref:microsoftcalendar-notification-signing' as const;
const SIGNING_SECRET = 'microsoftcalendar-notification-signing-secret-0123456789';
const MANAGEMENT = ['integrations.providers.read', 'integrations.connections.read', 'integrations.connect', 'integrations.callback', 'integrations.refresh', 'integrations.revoke', 'integrations.calls.read'];
const SYNC = ['integrations.subscriptions.create', 'integrations.subscriptions.read', 'integrations.subscriptions.delete', 'integrations.sync.run', 'integrations.events.read'];
const OPERATIONS = ['calendars.list', 'calendars.get', 'events.list', 'events.delta', 'events.get', 'events.create', 'events.update', 'events.delete', 'schedule.get', 'subscriptions.create', 'subscriptions.renew', 'subscriptions.delete'].map((name) => `microsoftcalendar.${name}`);
const WEBHOOKS = ['webhooks.integrations.register', 'webhooks.receive'];
const DAY = 86_400_000;

// Each test gets its own Graph simulator (a fresh mailbox) and clock.
let graph: GraphSimulator;
let clock = Date.now();
const now = () => new Date(clock);
const simulators: GraphSimulator[] = [];
after(async () => { for (const simulator of simulators) await simulator.close(); });

type Grants = Record<string, readonly string[]>;
const DEFAULT_GRANTS: Grants = {
  alice: [...MANAGEMENT, ...SYNC, ...OPERATIONS, ...WEBHOOKS],
  bob: [...MANAGEMENT, ...SYNC, ...OPERATIONS],
  mallory: [...MANAGEMENT, ...SYNC, ...OPERATIONS],
  // Background work (sync and renewal jobs) runs as the application's service principal on the subscriber's behalf.
  [SERVICE]: ['integrations.sync.run', 'integrations.subscriptions.maintain', ...OPERATIONS],
  'integration:microsoftcalendar': ['webhooks.receive'],
};

async function services(grants: Grants = DEFAULT_GRANTS) {
  clock = Date.now();
  graph = new GraphSimulator({ tenant: TENANT_ID, previouslyConsented: ['User.Read'], now: () => clock });
  await graph.listen();
  simulators.push(graph);
  // Paging links carry the simulator's origin here, which is the provider's apiBase in these tests.
  graph.linkOrigin = graph.origin;
  const authority = new TestAuthority();
  for (const [subject, capabilities] of Object.entries(grants)) for (const capability of capabilities) await authority.grant({ subject, capability });
  const custody = new MemoryCustody();
  for (const tenantId of ['tenant-a', 'tenant-b']) {
    await custody.store({ reference: { secretId: 'microsoft-oauth-client', tenantId }, value: graph.clientSecret, context: { tenantId, principalId: 'host', purpose: 'seed', authorizationRef: 'seed' } });
    await custody.store({ reference: { secretId: 'microsoftcalendar-notification-signing', tenantId }, value: SIGNING_SECRET, context: { tenantId, principalId: 'host', purpose: 'seed', authorizationRef: 'seed' } });
  }
  const app = createServices({
    memory: true,
    namespace: `mcal-${crypto.randomUUID()}`,
    application: 'calendar-app',
    authorizer: authority,
    credentials: custody,
    servicePrincipal: { principalId: SERVICE },
    outboundDestinationPolicy: { allowPrivateNetworks: true },
    integrations: {
      now,
      providers: [{
        definition: createMicrosoftCalendarProvider({ tenant: TENANT_ID, authority: graph.origin }),
        config: { apiBase: graph.origin },
        allowedHosts: ['127.0.0.1'],
        oauth: {
          clientId: graph.clientId, clientSecretRef: CLIENT_REF, redirectUri: 'https://calendar-app.example/integrations/callback',
          additionalScopes: [...MICROSOFT_ADDITIONAL_SCOPES],
          // Entra reports every permission the person consented to for this app, not only those requested.
          unrequestedScopePolicy: 'record',
        },
        sync: microsoftCalendarSync,
      }],
    },
  });
  // Graph's validation request and notification POSTs reach the host the way a public endpoint would hand them over.
  graph.validator = async (url, token) => {
    const answer = await app.integrations!.handshake({ integrationId: integrationOf(url), query: new URLSearchParams({ validationToken: token }) });
    return answer ? { status: answer.status, body: answer.body } : { status: 404, body: '' };
  };
  graph.deliver = async (url, body) => {
    try {
      await app.webhooks.receiveWebhook({ integrationId: integrationOf(url), rawBody: body, headers: { 'content-type': 'application/json' } });
      return 202;
    } catch {
      return 403;
    }
  };
  return { app, authority, custody };
}

const integrationOf = (url: string) => new URL(url).pathname.split('/').pop()!;
const who = (app: AppPortServices, claims: PrincipalClaims) => app.identify(claims)!;
const code = (expected: string, reason?: string) => (error: unknown) => isServiceAuthorityError(error) && error.code === expected && (reason === undefined || error.details.reason === reason);
const slot = (hour: number, days = 1) => ({ dateTime: new Date(Math.floor(clock / DAY) * DAY + days * DAY + hour * 3_600_000).toISOString().slice(0, 19), timeZone: 'UTC' });

async function connect(app: AppPortServices, claims = alice, options: { grant?: readonly string[]; scopes?: readonly string[] } = {}): Promise<IntegrationConnectionView> {
  const started = await app.invoke('integrations.connect', { provider: 'microsoftcalendar', strategy: 'oauth2', ...(options.scopes ? { scopes: options.scopes } : {}) }, { principal: who(app, claims) }) as ConnectResult & { authorizationUrl: string };
  const url = new URL(started.authorizationUrl);
  assert.equal(url.pathname, `/${TENANT_ID}/oauth2/v2.0/authorize`, 'the tenant-specific authority');
  assert.equal(url.searchParams.get('code_challenge_method'), 'S256');
  assert.ok(url.searchParams.get('scope')!.split(' ').includes(PERMISSIONS.offlineAccess));
  const { code: authCode, state } = graph.consent(started.authorizationUrl, options.grant ? { grant: options.grant } : {});
  return app.invoke('integrations.callback', { state, code: authCode }, { principal: who(app, claims) }) as Promise<IntegrationConnectionView>;
}

const call = <T = any>(app: AppPortServices, capability: string, connectionId: string, input: unknown, options: { idempotencyKey?: string; claims?: PrincipalClaims } = {}) =>
  app.invoke(`microsoftcalendar.${capability}`, { connectionId, input, ...(options.idempotencyKey ? { idempotencyKey: options.idempotencyKey } : {}) }, { principal: who(app, options.claims ?? alice) }) as Promise<T>;

/** Runs every due job (sync runs triggered by notifications, the initial sync, retries) until none is due. */
async function drain(app: AppPortServices, tenantId = 'tenant-a'): Promise<number> {
  let ran = 0;
  for (let round = 0; round < 20; round += 1) {
    const due = await app.jobs.listDueJobs(tenantId);
    if (!due.length) return ran;
    for (const job of due) if (await app.jobs.executeJob(tenantId, job.id, 'test-worker')) ran += 1;
  }
  return ran;
}

/** Runs the subscription's scheduled maintenance job now (the jobs system would run it at its time). */
async function maintainNow(app: AppPortServices, tenantId = 'tenant-a'): Promise<number> {
  let ran = 0;
  for (const job of await app.jobs.listJobs(tenantId)) {
    if (job.type === 'appport.integrations.maintain' && (job.status === 'scheduled' || job.status === 'pending') && await app.jobs.executeJob(tenantId, job.id, 'test-worker')) ran += 1;
  }
  return ran;
}

async function subscribe(app: AppPortServices, connectionId: string, claims = alice) {
  const integration = await app.webhooks.registerIntegration({ provider: 'microsoftcalendar', signingCredentialRef: SIGNING_REF }, who(app, claims));
  const subscription = await app.invoke('integrations.subscriptions.create', { connectionId, calendarId: 'default', inboundIntegrationId: integration.id, address: `https://calendar-app.example/webhooks/${integration.id}` }, { principal: who(app, claims) }) as any;
  return { integration, subscription };
}

const events = async (app: AppPortServices, subscriptionId: string, after = 0, claims = alice) =>
  (await app.invoke('integrations.events.read', { subscriptionId, after }, { principal: who(app, claims) })) as { events: any[]; next: number };

test('connect a Microsoft account (tenant authority, PKCE, offline_access): extra consented permissions are recorded, not granted; calls carry evidence and no token is stored in FeltDB', async () => {
  const { app } = await services();
  const connection = await connect(app);
  assert.equal(connection.state, 'connected');
  assert.equal(connection.refreshable, true);
  assert.ok(!connection.grantedScopes.includes('User.Read'), 'a permission this app did not request is not treated as granted');
  assert.ok(!connection.grantedScopes.includes(PERMISSIONS.offlineAccess));
  assert.ok(connection.grantedScopes.includes(PERMISSIONS.readWrite));
  const stored = JSON.stringify(await app.db.exportOperations());
  assert.ok(stored.includes('User.Read'), 'the unrequested permission is recorded on the connection');

  const created = await call(app, 'events.create', connection.id, { calendarId: 'default', reference: 'booking-1', subject: 'Consultation', start: slot(9), end: slot(10) }, { idempotencyKey: 'booking-1' });
  const again = await call(app, 'events.create', connection.id, { calendarId: 'default', reference: 'booking-1', subject: 'Consultation', start: slot(9), end: slot(10) }, { idempotencyKey: 'booking-1-retry' });
  assert.equal(again.id, created.id, 'Graph transactionId dedupes a retried create under a new key (simulated)');
  const schedule = await call(app, 'schedule.get', connection.id, { schedules: [graph.account], startDateTime: slot(0).dateTime, endDateTime: slot(23).dateTime });
  assert.ok(schedule.schedules[0].busy.length >= 1);
  const calls = await app.invoke('integrations.calls.read', { connectionId: connection.id }, { principal: who(app, alice) }) as { capability: string; outcome?: string }[];
  assert.ok(calls.some((record) => record.capability === 'microsoftcalendar.events.create'));
  const operations = JSON.stringify(await app.db.exportOperations());
  assert.ok(!/eyJ\.sim-|0\.sim-rt-/.test(operations), 'no access or refresh token in FeltDB');
});

test('least privilege: a person (or their admin policy) grants Calendars.ReadBasic only: calendars and free/busy work, event reads and writes are refused before any request to Graph', async () => {
  const { app } = await services();
  const connection = await connect(app, alice, { grant: [PERMISSIONS.readBasic] });
  assert.deepEqual(connection.grantedScopes, [PERMISSIONS.readBasic]);
  assert.ok((await call(app, 'calendars.list', connection.id, {})).items.length >= 1);
  const before = graph.requests.length;
  await assert.rejects(call(app, 'events.list', connection.id, { calendarId: 'default' }), code('DENIED', 'scope_not_granted'));
  await assert.rejects(call(app, 'events.create', connection.id, { calendarId: 'default', reference: 'r', subject: 'x', start: slot(9), end: slot(10) }, { idempotencyKey: 'ro' }), code('DENIED', 'scope_not_granted'));
  assert.equal(graph.requests.length, before, 'refused before any request');
});

test('default deny, ownership and tenant isolation: no grant, no call; another person cannot use the connection or read its subscription; another tenant cannot see it', async () => {
  const { app } = await services({ ...DEFAULT_GRANTS, bob: [...MANAGEMENT, ...SYNC, 'microsoftcalendar.calendars.list'] });
  const connection = await connect(app);
  await assert.rejects(call(app, 'calendars.list', connection.id, {}, { claims: bob }), (error: unknown) => isServiceAuthorityError(error) && ['DENIED', 'NOT_FOUND'].includes(error.code));
  const bobs = await connect(app, bob);
  await assert.rejects(call(app, 'events.list', bobs.id, { calendarId: 'default' }, { claims: bob }), code('DENIED'));
  const { subscription } = await subscribe(app, connection.id);
  await assert.rejects(app.invoke('integrations.events.read', { subscriptionId: subscription.id }, { principal: who(app, bob) }), (error: unknown) => isServiceAuthorityError(error) && ['DENIED', 'NOT_FOUND'].includes(error.code));
  await assert.rejects(app.invoke('integrations.subscriptions.read', { subscriptionId: subscription.id }, { principal: who(app, mallory) }), (error: unknown) => isServiceAuthorityError(error) && ['DENIED', 'NOT_FOUND'].includes(error.code));
  await assert.rejects(app.invoke('integrations.subscriptions.create', { connectionId: connection.id, calendarId: 'default', inboundIntegrationId: subscription.inboundIntegrationId, address: subscription.address }, { principal: who(app, mallory) }), (error: unknown) => isServiceAuthorityError(error));
});

test('credential lifecycle: Entra rotates the refresh token on every renewal; the host stores the new one, so a second renewal works', async () => {
  const { app } = await services();
  const connection = await connect(app);
  const refreshes = () => graph.count((r) => r.path.endsWith('/oauth2/v2.0/token'));
  const before = refreshes();
  graph.expireAccessTokens();
  await call(app, 'calendars.list', connection.id, {});
  graph.expireAccessTokens();
  await call(app, 'calendars.list', connection.id, {});
  assert.equal(refreshes(), before + 2, 'both renewals succeeded: the rotated refresh token was kept (the simulator refuses a spent one)');
});

test('consent removed by the person or an administrator: the connection needs reauthorization, which restores the same connection', async () => {
  const { app } = await services();
  const connection = await connect(app);
  graph.revokeConsent();
  graph.expireAccessTokens();
  await assert.rejects(call(app, 'calendars.list', connection.id, {}), (error: unknown) => isServiceAuthorityError(error));
  const state = (await app.invoke('integrations.connections.read', { connectionId: connection.id }, { principal: who(app, alice) })) as IntegrationConnectionView;
  assert.equal(state.state, 'reauthorization_required');
  const started = await app.invoke('integrations.connect', { provider: 'microsoftcalendar', strategy: 'oauth2', connectionId: connection.id }, { principal: who(app, alice) }) as ConnectResult & { authorizationUrl: string };
  const { code: authCode, state: oauthState } = graph.consent(started.authorizationUrl);
  const restored = await app.invoke('integrations.callback', { state: oauthState, code: authCode }, { principal: who(app, alice) }) as IntegrationConnectionView;
  assert.deepEqual([restored.id, restored.state], [connection.id, 'connected']);
  await call(app, 'calendars.list', connection.id, {});
});

test('sync: subscribe (Graph validates the endpoint through the host handshake), initial sync, notification-driven sync, normalized events, duplicates suppressed, forged clientState refused', async () => {
  const { app } = await services();
  const connection = await connect(app);
  const seed = await call(app, 'events.create', connection.id, { calendarId: 'default', reference: 'seed', subject: 'Seed', start: slot(9), end: slot(10), attendees: [{ address: 'guest@contoso.example' }] }, { idempotencyKey: 'seed' });
  graph.dropPendingNotifications();
  const listened: string[] = [];
  app.integrations!.onCalendarEvent((event) => { listened.push(event.event.externalId); });

  const { integration, subscription } = await subscribe(app, connection.id);
  assert.equal(subscription.state, 'active');
  assert.ok(Date.parse(subscription.expiresAt) > clock);
  assert.ok(!('clientStateDigest' in subscription) && !JSON.stringify(subscription).includes(SIGNING_SECRET));
  // The handshake is answered only while a subscription is being created.
  assert.equal(await app.integrations!.handshake({ integrationId: integration.id, query: new URLSearchParams({ validationToken: 'probe' }) }), null);

  await drain(app);
  let page = await events(app, subscription.id);
  assert.equal(page.events.length, 1);
  const first = page.events[0];
  assert.equal(first.type, 'calendar.event.upserted');
  assert.equal(first.event.schema, 'appport.calendar.event/1');
  assert.equal(first.event.provider, 'microsoftcalendar');
  assert.equal(first.event.externalId, seed.id);
  assert.equal(first.event.start.kind, 'instant');
  assert.equal(first.event.attendees[0].email, 'guest@contoso.example');
  assert.equal(first.event.source.subject, 'Seed', 'the provider projection is kept beside the normalized fields');
  assert.equal(first.event.source.originalStartTimeZone, 'UTC');
  assert.deepEqual(listened, [seed.id]);

  // Someone edits the event in Outlook: Graph notifies, the host syncs, one new state is recorded.
  graph.externalChange('cal-default', { update: { id: seed.id, fields: { subject: 'Seed (moved)' } } });
  const deliveredBefore = graph.deliveries.length;
  await graph.flushNotifications();
  assert.equal(graph.deliveries[deliveredBefore]!.status, 202);
  await drain(app);
  page = await events(app, subscription.id, page.next);
  assert.deepEqual(page.events.map((e) => [e.event.title, e.sequence]), [['Seed (moved)', 2]]);

  // The same delivery again is a replay; a sync run without changes records nothing.
  const replay = graph.deliveries[deliveredBefore]!;
  await assert.rejects(app.webhooks.receiveWebhook({ integrationId: integration.id, rawBody: JSON.stringify(replay.body), headers: {} }), code('DENIED', 'replayed'));
  const manual = await app.invoke('integrations.sync.run', { subscriptionId: subscription.id }, { principal: who(app, alice) }) as { recorded: number };
  assert.equal(manual.recorded, 0);

  // A notification signed with another secret is refused; one made with the right secret for another subscription id is ignored.
  const forged = { value: [{ subscriptionId: subscription.externalId, changeType: 'updated', subscriptionExpirationDateTime: subscription.expiresAt, resourceData: { id: seed.id }, clientState: clientState('attacker-secret-0123456789') }] };
  await assert.rejects(app.webhooks.receiveWebhook({ integrationId: integration.id, rawBody: JSON.stringify(forged), headers: {} }), code('DENIED'));
  const misrouted = { value: [{ ...forged.value[0], clientState: clientState(SIGNING_SECRET) }] };
  const accepted = await app.webhooks.receiveWebhook({ integrationId: integration.id, rawBody: JSON.stringify(misrouted), headers: {} });
  assert.equal(accepted.accepted, true);
  assert.deepEqual(accepted.result, { routed: 0, ignored: ['client_state_mismatch'] }, 'a valid clientState that is not this subscription\'s does not trigger work');

  // Removal is delivered as a removal.
  graph.externalChange('cal-default', { delete: seed.id });
  await graph.flushNotifications();
  await drain(app);
  page = await events(app, subscription.id, page.next);
  assert.deepEqual(page.events.map((e) => [e.type, e.event.externalId]), [['calendar.event.removed', seed.id]]);
});

test('missed notifications and expired delta tokens: a lifecycle "missed" or the reconciliation timer catches up; an expired cursor starts a full round that records nothing twice', async () => {
  const { app } = await services();
  const connection = await connect(app);
  const { subscription } = await subscribe(app, connection.id);
  await drain(app);
  const a = graph.externalChange('cal-default', { create: { subject: 'Lost 1', start: slot(11), end: slot(12) } })!;
  assert.equal(graph.dropPendingNotifications(), 1, 'the change notification is lost');
  let page = await events(app, subscription.id);
  assert.equal(page.events.length, 0);
  graph.lifecycle(subscription.externalId, 'missed');
  await graph.flushNotifications();
  await drain(app);
  page = await events(app, subscription.id);
  assert.deepEqual(page.events.map((e) => e.event.externalId), [a.id]);

  // Lost without any signal: the maintenance pass reconciles once the interval has passed.
  const b = graph.externalChange('cal-default', { create: { subject: 'Lost 2', start: slot(13), end: slot(14) } })!;
  graph.dropPendingNotifications();
  clock += 7 * 3_600_000;
  assert.ok(await maintainNow(app) >= 1);
  await drain(app);
  page = await events(app, subscription.id, page.next);
  assert.deepEqual(page.events.map((e) => e.event.externalId), [b.id]);

  // Graph forgets the delta token: the next run starts a full round; unchanged events are duplicates and not recorded.
  graph.expireDeltaTokens();
  const run = await app.invoke('integrations.sync.run', { subscriptionId: subscription.id }, { principal: who(app, alice) }) as { resynced: boolean; recorded: number; duplicates: number };
  assert.deepEqual([run.resynced, run.recorded], [true, 0]);
  assert.equal(run.duplicates, 2);
});

test('subscription lifecycle: renewal before expiry (PATCH), reauthorizationRequired renews now, subscriptionRemoved resubscribes; delete stops it at Graph', async () => {
  const { app } = await services();
  const connection = await connect(app);
  const { subscription } = await subscribe(app, connection.id);
  await drain(app);
  const firstExpiry = Date.parse(subscription.expiresAt);
  // Move to within the renewal margin (20% of the maximum lifetime before expiry).
  clock = firstExpiry - 0.1 * microsoftCalendarSync.maxSubscriptionSeconds * 1000;
  assert.ok(await maintainNow(app) >= 1);
  let current = await app.invoke('integrations.subscriptions.read', { subscriptionId: subscription.id }, { principal: who(app, alice) }) as any;
  assert.equal(current.state, 'active');
  assert.equal(current.externalId, subscription.externalId, 'renewed in place');
  assert.ok(Date.parse(current.expiresAt) > firstExpiry);
  assert.equal(current.renewals, 1);
  assert.equal(graph.subscription(subscription.externalId)!.expiration, Date.parse(current.expiresAt));

  graph.lifecycle(current.externalId, 'reauthorizationRequired');
  await graph.flushNotifications();
  await drain(app);
  current = await app.invoke('integrations.subscriptions.read', { subscriptionId: subscription.id }, { principal: who(app, alice) }) as any;
  assert.equal(current.renewals, 2);

  graph.lifecycle(current.externalId, 'subscriptionRemoved');
  await graph.flushNotifications();
  await drain(app);
  current = await app.invoke('integrations.subscriptions.read', { subscriptionId: subscription.id }, { principal: who(app, alice) }) as any;
  assert.equal(current.state, 'active');
  assert.notEqual(current.externalId, subscription.externalId, 'a new Graph subscription replaced the removed one');
  assert.ok(graph.subscription(current.externalId));

  const deleted = await app.invoke('integrations.subscriptions.delete', { subscriptionId: subscription.id }, { principal: who(app, alice) }) as any;
  assert.equal(deleted.state, 'stopped');
  assert.equal(graph.subscription(current.externalId), undefined, 'deleted at Graph');
  // Maintenance jobs scheduled before the stop still fire; they find a newer generation and do nothing.
  const requests = graph.requests.length;
  clock += 10 * DAY;
  await maintainNow(app);
  await drain(app);
  assert.equal(graph.requests.length, requests, 'no Graph call for a stopped subscription');
  assert.equal(((await app.invoke('integrations.subscriptions.read', { subscriptionId: subscription.id }, { principal: who(app, alice) })) as any).state, 'stopped');
});

test('revocation: Microsoft has no revocation endpoint (recorded as not_supported); the connection ends locally and its subscriptions are stopped at Graph', async () => {
  const { app } = await services();
  const connection = await connect(app);
  const { subscription } = await subscribe(app, connection.id);
  await drain(app);
  const revoked = await app.invoke('integrations.revoke', { connectionId: connection.id }, { principal: who(app, alice) }) as IntegrationConnectionView;
  assert.deepEqual([revoked.state, revoked.providerRevocation], ['revoked', 'not_supported']);
  assert.equal(graph.subscription(subscription.externalId), undefined);
  const after = await app.invoke('integrations.subscriptions.read', { subscriptionId: subscription.id }, { principal: who(app, alice) }) as any;
  assert.equal(after.state, 'stopped');
  await assert.rejects(call(app, 'calendars.list', connection.id, {}), (error: unknown) => isServiceAuthorityError(error));
});

test('an endpoint that does not answer the validation request: Graph refuses the subscription and the host records it as failed', async () => {
  const { app } = await services();
  const connection = await connect(app);
  const validator = graph.validator;
  graph.validator = async () => ({ status: 500, body: '' });
  try {
    await assert.rejects(subscribe(app, connection.id), (error: unknown) => isServiceAuthorityError(error));
  } finally {
    graph.validator = validator;
  }
  const list = await app.invoke('integrations.subscriptions.read', { connectionId: connection.id }, { principal: who(app, alice) }) as any[];
  assert.deepEqual(list.map((s) => s.state), ['failed']);
});
