/**
 * Slack (providers/slack) hosted by AppPort Services: the real provider package run through the integration host
 * (OAuth v2 through the Slack OAuth profile, custody, AuthBoundry, egress, evidence), inbound webhooks (Slack's v0
 * signature, freshness, dedupe, claims and retries) and the inbound event intake (routing by recorded account,
 * delivery authorization, durable envelopes, interactions), against the package's Slack simulator over loopback HTTP.
 *
 * Simulated, not verified against Slack: no Slack endpoint is contacted. These tests prove that Services and the
 * provider compose correctly under the behavior the simulator models (see its header).
 */
import assert from 'node:assert/strict';
import { after, test } from 'node:test';

import { createServices, isServiceAuthorityError, type AppPortServices, type ConnectResult, type IntegrationConnectionView, type PrincipalClaims, type RecordedInboundEvent } from '../src/index.js';
import { createSlackProvider, SCOPES, slackEvents, slackOAuthProfile } from '../providers/slack/src/index.js';
import { SlackSimulator } from '../providers/slack/src/testing/simulator.js';
import { TestAuthority } from './support/authority.js';
import { MemoryCustody } from './support/custody.js';

const alice: PrincipalClaims = { principalId: 'alice', principalType: 'host_session', tenantId: 'tenant-a' };
const bob: PrincipalClaims = { principalId: 'bob', principalType: 'host_session', tenantId: 'tenant-a' };
const mallory: PrincipalClaims = { principalId: 'mallory', principalType: 'host_session', tenantId: 'tenant-b' };
const CLIENT_REF = 'credential-ref:slack-oauth-client' as const;
const SIGNING_REF = 'credential-ref:slack-signing-secret' as const;
const SIGNING_SECRET = 'slack-signing-secret-0123456789abcdef';
const MANAGEMENT = ['integrations.providers.read', 'integrations.connections.read', 'integrations.connect', 'integrations.callback', 'integrations.refresh', 'integrations.revoke', 'integrations.calls.read', 'integrations.inbound_events.read'];
const OPERATIONS = ['identity.get', 'workspace.get', 'channels.list', 'channels.get', 'channels.members', 'channels.join', 'messages.send', 'messages.update', 'messages.delete', 'messages.history', 'messages.replies', 'messages.search', 'users.get', 'users.lookup', 'users.profile'].map((name) => `slack.${name}`);
const WEBHOOKS = ['webhooks.integrations.register', 'webhooks.receive'];
const BOT = [SCOPES.channelsRead, SCOPES.channelsJoin, SCOPES.channelsHistory, SCOPES.chatWrite, SCOPES.teamRead];
const ACME = 'T0ACME';
const GLOBEX = 'T0GLOBEX';
const ALICE_SLACK = 'U0ALICE';
const BOB_SLACK = 'U0BOB';

let slackSim: SlackSimulator;
let clock = Date.now();
const now = () => new Date(clock);
const simulators: SlackSimulator[] = [];
after(async () => { for (const simulator of simulators) await simulator.close(); });

type Grants = Record<string, readonly string[]>;
const DEFAULT_GRANTS: Grants = {
  alice: [...MANAGEMENT, ...OPERATIONS, ...WEBHOOKS],
  bob: [...MANAGEMENT, ...OPERATIONS],
  mallory: [...MANAGEMENT, ...OPERATIONS],
  'integration:slack': ['webhooks.receive', 'integrations.inbound_events.deliver'],
};

async function services(grants: Grants = DEFAULT_GRANTS, options: { tokenRotation?: boolean; unrequestedScopePolicy?: 'refuse' | 'record' } = {}) {
  clock = Date.now();
  slackSim = new SlackSimulator({ signingSecret: SIGNING_SECRET, now: () => clock, ...(options.tokenRotation ? { tokenRotation: true } : {}) });
  await slackSim.listen();
  simulators.push(slackSim);
  for (const [team, name] of [[ACME, 'Acme'], [GLOBEX, 'Globex']] as const) {
    slackSim.addWorkspace(team, { name });
    slackSim.addUser(team, ALICE_SLACK, { name: 'Alice', email: 'alice@example.test' });
    slackSim.addUser(team, BOB_SLACK, { name: 'Bob' });
    slackSim.addChannel(team, 'C0GENERAL', { name: 'general', members: [ALICE_SLACK, BOB_SLACK] });
  }
  const authority = new TestAuthority();
  for (const [subject, capabilities] of Object.entries(grants)) for (const capability of capabilities) await authority.grant({ subject, capability });
  const custody = new MemoryCustody();
  for (const tenantId of ['tenant-a', 'tenant-b']) {
    await custody.store({ reference: { secretId: 'slack-oauth-client', tenantId }, value: slackSim.clientSecret, context: { tenantId, principalId: 'host', purpose: 'seed', authorizationRef: 'seed' } });
    await custody.store({ reference: { secretId: 'slack-signing-secret', tenantId }, value: SIGNING_SECRET, context: { tenantId, principalId: 'host', purpose: 'seed', authorizationRef: 'seed' } });
  }
  const app = createServices({
    memory: true,
    namespace: `slack-${crypto.randomUUID()}`,
    application: 'chat-app',
    authorizer: authority,
    credentials: custody,
    outboundDestinationPolicy: { allowPrivateNetworks: true },
    integrations: {
      now,
      providers: [{
        definition: createSlackProvider({ origin: slackSim.origin }),
        config: { apiBase: slackSim.origin },
        allowedHosts: ['127.0.0.1'],
        oauth: {
          clientId: slackSim.clientId, clientSecretRef: CLIENT_REF, redirectUri: 'https://chat-app.example/integrations/callback',
          // Slack reports every scope granted to the bot in the workspace so far, not only those requested.
          ...(options.unrequestedScopePolicy ? { unrequestedScopePolicy: options.unrequestedScopePolicy } : { unrequestedScopePolicy: 'record' as const }),
        },
        oauthProfile: slackOAuthProfile({ origin: slackSim.origin }),
        events: slackEvents,
      }],
    },
  });
  // The host's public Slack route: hands the request to receiveWebhook and writes what Slack must be answered.
  slackSim.configureDelivery(async ({ url, headers, body }) => {
    try {
      const result = await app.webhooks.receiveWebhook({ integrationId: integrationOf(url), rawBody: body, headers });
      const response = (result.result as { response?: { status: number; body: string; contentType: string } } | undefined)?.response;
      return response ? { status: response.status, body: response.body, contentType: response.contentType } : { status: 200 };
    } catch (error) {
      // A duplicate (Slack's retry of something already processed) is acknowledged, or Slack retries it forever.
      if (isServiceAuthorityError(error) && error.code === 'DENIED' && error.details.reason === 'replayed') return { status: 200 };
      if (isServiceAuthorityError(error) && ['DENIED', 'INVALID_REQUEST'].includes(error.code)) return { status: 401 };
      return { status: 500 };
    }
  }, 'https://chat-app.example/slack/events/pending');
  return { app, authority, custody };
}

const integrationOf = (url: string) => new URL(url).pathname.split('/').pop()!;
const who = (app: AppPortServices, claims: PrincipalClaims) => app.identify(claims)!;
/** A provider failure surfaced by the host (IntegrationError): matched on the provider's error code. */
const providerFailed = (expected: string) => (error: unknown) => isServiceAuthorityError(error) && ((error as { providerError?: { code?: unknown } }).providerError?.code === expected || error.code === expected);
const code = (expected: string, reason?: string) => (error: unknown) => isServiceAuthorityError(error) && error.code === expected && (reason === undefined || error.details.reason === reason);

async function install(app: AppPortServices, team: string, options: { claims?: PrincipalClaims; scopes?: readonly string[]; owner?: 'application' | 'person'; slackUser?: string; connectionId?: string } = {}): Promise<IntegrationConnectionView> {
  const claims = options.claims ?? alice;
  const started = await app.invoke('integrations.connect', {
    provider: 'slack', strategy: 'oauth2', owner: options.owner ?? 'application', scopes: options.scopes ?? BOT, ...(options.connectionId ? { connectionId: options.connectionId } : {}),
  }, { principal: who(app, claims) }) as ConnectResult & { authorizationUrl: string };
  const { code: authCode, state } = slackSim.consent(started.authorizationUrl, { team, user: options.slackUser ?? ALICE_SLACK });
  return app.invoke('integrations.callback', { state, code: authCode }, { principal: who(app, claims) }) as Promise<IntegrationConnectionView>;
}

const call = <T = any>(app: AppPortServices, capability: string, connectionId: string, input: unknown, options: { idempotencyKey?: string; claims?: PrincipalClaims } = {}) =>
  app.invoke(`slack.${capability}`, { connectionId, input, ...(options.idempotencyKey ? { idempotencyKey: options.idempotencyKey } : {}) }, { principal: who(app, options.claims ?? alice) }) as Promise<T>;

const connectionOf = (app: AppPortServices, id: string, claims = alice) => app.invoke('integrations.connections.read', { connectionId: id }, { principal: who(app, claims) }) as Promise<IntegrationConnectionView>;

async function inbound(app: AppPortServices, claims = alice) {
  const integration = await app.webhooks.registerIntegration({ provider: 'slack', signingCredentialRef: SIGNING_REF }, who(app, claims));
  slackSim.eventsUrl = `https://chat-app.example/slack/events/${integration.id}`;
  slackSim.interactionsUrl = slackSim.eventsUrl;
  return integration;
}

const recorded = async (app: AppPortServices, connectionId: string, claims = alice) =>
  ((await app.invoke('integrations.inbound_events.read', { connectionId }, { principal: who(app, claims) })) as { events: RecordedInboundEvent[] }).events;

test('workspace installations: two workspaces, bot scopes in `scope` only, the account is what Slack reported, calls carry evidence, no token in FeltDB', async () => {
  const { app } = await services();
  const started = await app.invoke('integrations.connect', { provider: 'slack', owner: 'application', scopes: BOT }, { principal: who(app, alice) }) as ConnectResult & { authorizationUrl: string };
  const url = new URL(started.authorizationUrl);
  assert.equal(url.pathname, '/oauth/v2/authorize');
  assert.equal(url.searchParams.get('scope'), BOT.join(','));
  assert.equal(url.searchParams.get('user_scope'), null);

  const acme = await install(app, ACME);
  const globex = await install(app, GLOBEX);
  assert.equal(acme.state, 'connected');
  assert.equal(acme.ownerKind, 'application');
  assert.deepEqual(acme.account, { id: ACME, name: 'Acme', attributes: { tokenType: 'bot', appId: slackSim.appId, botUserId: slackSim.botUserId(ACME), installerUserId: ALICE_SLACK } });
  assert.equal(globex.account?.id, GLOBEX);
  assert.deepEqual([...acme.grantedScopes].sort(), [...BOT].sort());

  assert.equal((await call(app, 'identity.get', acme.id, {})).teamId, ACME);
  assert.equal((await call(app, 'identity.get', globex.id, {})).teamId, GLOBEX);
  await call(app, 'channels.join', acme.id, { channel: 'C0GENERAL' }, { idempotencyKey: 'join-1' });
  await call(app, 'messages.send', acme.id, { channel: 'C0GENERAL', text: 'Hello Acme' }, { idempotencyKey: 'hello-1' });
  assert.equal(slackSim.messages(ACME, 'C0GENERAL').length, 1);
  assert.equal(slackSim.messages(GLOBEX, 'C0GENERAL').length, 0, 'one workspace\'s connection never reaches another');

  const view = await connectionOf(app, acme.id);
  assert.ok(view.lastUsedAt, 'the last successful operation is recorded');
  const calls = await app.invoke('integrations.calls.read', { connectionId: acme.id }, { principal: who(app, alice) }) as { capability: string }[];
  assert.ok(calls.some((record) => record.capability === 'slack.messages.send'));
  const operations = JSON.stringify(await app.db.exportOperations());
  assert.ok(!/xox[bpe]-/.test(operations), 'no Slack token in FeltDB');
  assert.ok(!operations.includes(SIGNING_SECRET), 'no signing secret in FeltDB');
});

test('bot vs user tokens: a person authorization sends user scopes only; search works for the person and is refused on the workspace connection', async () => {
  const { app } = await services();
  const workspace = await install(app, ACME);
  const started = await app.invoke('integrations.connect', { provider: 'slack', owner: 'person', scopes: [SCOPES.searchRead, SCOPES.channelsJoin] }, { principal: who(app, bob) }) as ConnectResult & { authorizationUrl: string };
  const url = new URL(started.authorizationUrl);
  assert.equal(url.searchParams.get('user_scope'), SCOPES.searchRead, 'a bot-only scope is not sent for a person');
  assert.equal(url.searchParams.get('scope'), null);
  const { code: authCode, state } = slackSim.consent(started.authorizationUrl, { team: ACME, user: BOB_SLACK });
  const personal = await app.invoke('integrations.callback', { state, code: authCode }, { principal: who(app, bob) }) as IntegrationConnectionView;
  assert.equal(personal.ownerKind, 'person');
  assert.deepEqual(personal.account?.attributes, { tokenType: 'user', appId: slackSim.appId, userId: BOB_SLACK });
  slackSim.externalMessage(ACME, 'C0GENERAL', ALICE_SLACK, 'quarterly numbers');
  assert.equal((await call(app, 'messages.search', personal.id, { query: 'quarterly' }, { claims: bob })).total, 1);
  // The workspace connection was never granted search:read: refused by the host before any request.
  const before = slackSim.requests.length;
  await assert.rejects(call(app, 'messages.search', workspace.id, { query: 'quarterly' }), code('DENIED', 'scope_not_granted'));
  assert.equal(slackSim.requests.length, before);
  // A person's connection is theirs: Alice cannot use Bob's.
  await assert.rejects(call(app, 'messages.search', personal.id, { query: 'x' }), (error: unknown) => isServiceAuthorityError(error) && ['DENIED', 'NOT_FOUND'].includes(error.code));
});

test('least privilege and default deny: a scope not granted is refused before any request; a capability not granted by AuthBoundry is refused', async () => {
  const { app } = await services({ ...DEFAULT_GRANTS, bob: [...MANAGEMENT, 'slack.identity.get'] });
  const narrow = await install(app, ACME, { scopes: [SCOPES.chatWrite] });
  const before = slackSim.requests.length;
  await assert.rejects(call(app, 'channels.list', narrow.id, {}), code('DENIED', 'scope_not_granted'));
  await assert.rejects(call(app, 'messages.history', narrow.id, { channel: 'C0GENERAL' }), code('DENIED', 'scope_not_granted'));
  assert.equal(slackSim.requests.length, before, 'nothing reached Slack');
  // Bob may read identity, not send: AuthBoundry decides per capability, whatever the installation can do.
  assert.equal((await call(app, 'identity.get', narrow.id, {}, { claims: bob })).teamId, ACME);
  await assert.rejects(call(app, 'messages.send', narrow.id, { channel: 'C0GENERAL', text: 'x' }, { idempotencyKey: 'b1', claims: bob }), code('DENIED'));
});

test('organization isolation: another tenant cannot see or use a workspace connection, and its own installation of the same workspace is separate', async () => {
  const { app } = await services();
  const acme = await install(app, ACME);
  await assert.rejects(call(app, 'identity.get', acme.id, {}, { claims: mallory }), (error: unknown) => isServiceAuthorityError(error) && ['DENIED', 'NOT_FOUND'].includes(error.code));
  await assert.rejects(connectionOf(app, acme.id, mallory), (error: unknown) => isServiceAuthorityError(error) && ['DENIED', 'NOT_FOUND'].includes(error.code));
  await assert.rejects(app.invoke('integrations.revoke', { connectionId: acme.id }, { principal: who(app, mallory) }), (error: unknown) => isServiceAuthorityError(error) && ['DENIED', 'NOT_FOUND'].includes(error.code));
  await assert.rejects(app.invoke('integrations.inbound_events.read', { connectionId: acme.id }, { principal: who(app, mallory) }), (error: unknown) => isServiceAuthorityError(error) && ['DENIED', 'NOT_FOUND'].includes(error.code));
  const theirs = await install(app, GLOBEX, { claims: mallory });
  assert.notEqual(theirs.id, acme.id);
  await assert.rejects(call(app, 'identity.get', theirs.id, {}), (error: unknown) => isServiceAuthorityError(error) && ['DENIED', 'NOT_FOUND'].includes(error.code));
});

test('one connection per workspace: a second installation of the same workspace is refused without revoking the first; reauthorization must return the same workspace', async () => {
  const { app } = await services();
  const acme = await install(app, ACME);
  await assert.rejects(install(app, ACME), code('CONFLICT', 'account_already_connected'));
  assert.equal((await call(app, 'identity.get', acme.id, {})).teamId, ACME, 'Slack reissued the same bot token; it still works');
  assert.equal(slackSim.count((r) => r.method === 'auth.revoke'), 0);

  // Reauthorization: same workspace is fine, another workspace is refused.
  slackSim.uninstall(ACME);
  await assert.rejects(call(app, 'identity.get', acme.id, {}), providerFailed('UNAUTHORIZED'));
  assert.equal((await connectionOf(app, acme.id)).state, 'reauthorization_required');
  const wrong = await install(app, GLOBEX, { connectionId: acme.id }).catch((error) => error);
  assert.ok(code('CONFLICT', 'account_mismatch')(wrong), String(wrong));
  const afterMismatch = await connectionOf(app, acme.id);
  assert.equal(afterMismatch.state, 'failed');
  assert.equal(afterMismatch.lastError?.code, 'account_mismatch');
  assert.equal(afterMismatch.account?.id, ACME, 'the connection still names its own workspace');
  const fixed = await install(app, ACME, { connectionId: acme.id });
  assert.equal(fixed.state, 'connected');
  assert.equal((await call(app, 'identity.get', acme.id, {})).teamId, ACME);
});

test('credential lifecycle: rotating tokens are renewed before expiry (both tokens rotate); a token Slack rejects moves the connection to reauthorization_required', async () => {
  const { app } = await services(DEFAULT_GRANTS, { tokenRotation: true });
  const acme = await install(app, ACME);
  assert.equal(acme.refreshable, true);
  assert.ok(acme.accessExpiresAt);
  clock += 43_200_000 + 60_000; // past the 12-hour access token lifetime
  assert.equal((await call(app, 'workspace.get', acme.id, {})).id, ACME);
  assert.equal(slackSim.count((r) => r.method === 'oauth.v2.access'), 2, 'one install, one refresh');
  clock += 43_200_000 + 60_000;
  assert.equal((await call(app, 'workspace.get', acme.id, {})).id, ACME, 'the rotated refresh token was stored and used');
  assert.equal(slackSim.count((r) => r.method === 'oauth.v2.access'), 3);

  slackSim.uninstall(ACME);
  await assert.rejects(call(app, 'workspace.get', acme.id, {}), providerFailed('UNAUTHORIZED'));
  assert.equal((await connectionOf(app, acme.id)).state, 'reauthorization_required');
  await assert.rejects(call(app, 'workspace.get', acme.id, {}), code('DENIED', 'connection_reauthorization_required'));
});

test('revocation: integrations.revoke calls auth.revoke with the token, ends the connection and deletes the credential', async () => {
  const { app } = await services();
  const acme = await install(app, ACME);
  const revoked = await app.invoke('integrations.revoke', { connectionId: acme.id }, { principal: who(app, alice) }) as IntegrationConnectionView;
  assert.equal(revoked.state, 'revoked');
  assert.equal(slackSim.count((r) => r.method === 'auth.revoke' && r.status === 200), 1);
  await assert.rejects(call(app, 'identity.get', acme.id, {}), code('DENIED'));
});

test('rate limiting and lost answers through the host: 429 is RATE_LIMITED with retry guidance; a send whose answer is lost is an unknown outcome, not a failure', async () => {
  const { app } = await services();
  const acme = await install(app, ACME);
  await call(app, 'channels.join', acme.id, { channel: 'C0GENERAL' }, { idempotencyKey: 'j' });
  slackSim.throttle(1);
  await assert.rejects(call(app, 'channels.list', acme.id, {}), (error: unknown) => isServiceAuthorityError(error) && /RATE_LIMITED|rate/i.test(`${error.code} ${JSON.stringify(error.details)}`));
  slackSim.failNext({ method: 'chat.postMessage', status: 503, afterApply: true });
  const lost = await call(app, 'messages.send', acme.id, { channel: 'C0GENERAL', text: 'maybe' }, { idempotencyKey: 'lost-1' }).catch((error) => error);
  assert.ok(isServiceAuthorityError(lost), String(lost));
  assert.match(JSON.stringify(lost.details), /unknown/i);
  assert.equal(slackSim.messages(ACME, 'C0GENERAL').length, 1, 'it was posted');
});

test('Events API: url_verification is answered; a signed message event is routed to its workspace connection, authorized, recorded, delivered once', async () => {
  const { app } = await services();
  const acme = await install(app, ACME);
  const globex = await install(app, GLOBEX);
  await inbound(app);
  const verification = await slackSim.verifyUrl('challenge-123');
  assert.equal(verification.echoed, true);

  const seen: RecordedInboundEvent[] = [];
  app.integrations!.onInboundEvent((event) => { seen.push(event); });
  slackSim.externalMessage(ACME, 'C0GENERAL', ALICE_SLACK, 'ship it');
  assert.deepEqual(await slackSim.flushEvents(), [200]);
  assert.equal(seen.length, 1);
  const event = seen[0]!;
  assert.equal(event.connectionId, acme.id);
  assert.equal(event.account, ACME);
  assert.equal(event.type, 'slack.message');
  assert.equal(event.state, 'recorded', 'listeners see the durable record before it is marked delivered');
  assert.deepEqual(event.actor, { kind: 'user', id: ALICE_SLACK });
  assert.deepEqual(event.resource, { kind: 'channel', id: 'C0GENERAL' });
  assert.equal(event.signature, 'verified');
  assert.ok(event.decisionId, 'the delivery decision is recorded');
  assert.equal((event.source as any).token, undefined, 'the verification token is not kept');

  // Slack retries the same event (it did not see our answer): acknowledged, not delivered again.
  assert.equal(await slackSim.retryEvent(slackSim.deliveries.at(-1)!.eventId!, 1), 200);
  assert.equal(seen.length, 1);
  const stored = await recorded(app, acme.id);
  assert.equal(stored.length, 1);
  assert.equal(stored[0]!.state, 'delivered');
  assert.equal(stored[0]!.deliveries, 1);
  assert.equal((await recorded(app, globex.id)).length, 0, 'the other workspace saw nothing');
  assert.ok((await connectionOf(app, acme.id)).lastEventAt, 'event subscription health: the last event is recorded');
});

test('Events API: bad signature and stale timestamp are refused before anything is read; nothing is recorded', async () => {
  const { app } = await services();
  const acme = await install(app, ACME);
  const integration = await inbound(app);
  const body = JSON.stringify({ type: 'event_callback', team_id: ACME, api_app_id: slackSim.appId, event_id: 'Ev0FORGED', event_time: Math.floor(clock / 1000), event: { type: 'message', channel: 'C0GENERAL', user: ALICE_SLACK, text: 'forged' } });
  await assert.rejects(app.webhooks.receiveWebhook({ integrationId: integration.id, rawBody: body, headers: slackSim.sign(body, { secret: 'not-the-secret' }) }), code('DENIED'));
  await assert.rejects(app.webhooks.receiveWebhook({ integrationId: integration.id, rawBody: body, headers: slackSim.sign(body, { timestamp: Math.floor(clock / 1000) - 600 }) }), code('DENIED', 'stale_timestamp'));
  const headers = slackSim.sign(body);
  await assert.rejects(app.webhooks.receiveWebhook({ integrationId: integration.id, rawBody: body.replace('forged', 'FORGED'), headers }), code('DENIED'));
  assert.equal((await recorded(app, acme.id)).length, 0);
  // The genuine request is accepted once; the same request again is a replay.
  await app.webhooks.receiveWebhook({ integrationId: integration.id, rawBody: body, headers });
  await assert.rejects(app.webhooks.receiveWebhook({ integrationId: integration.id, rawBody: body, headers }), code('DENIED', 'replayed'));
  assert.equal((await recorded(app, acme.id)).length, 1);
});

test('Events API: a workspace id in an event is never trusted: an unconnected workspace, another tenant\'s workspace and another app are unrouted, not delivered', async () => {
  const { app } = await services();
  const acme = await install(app, ACME);
  // Tenant B connected Globex; tenant A's inbound integration receives an event naming Globex.
  const theirs = await install(app, GLOBEX, { claims: mallory });
  const integration = await inbound(app);
  const seen: RecordedInboundEvent[] = [];
  app.integrations!.onInboundEvent((event) => { seen.push(event); });
  slackSim.externalMessage(GLOBEX, 'C0GENERAL', ALICE_SLACK, 'for globex');
  assert.deepEqual(await slackSim.flushEvents(), [200], 'acknowledged (Slack would retry otherwise)');
  // Signed correctly but for another Slack app.
  const body = JSON.stringify({ type: 'event_callback', team_id: ACME, api_app_id: 'A0OTHERAPP', event_id: 'Ev0OTHERAPP', event_time: Math.floor(clock / 1000), event: { type: 'message', channel: 'C0GENERAL', user: ALICE_SLACK } });
  await app.webhooks.receiveWebhook({ integrationId: integration.id, rawBody: body, headers: slackSim.sign(body) });
  assert.equal(seen.length, 0);
  assert.equal((await recorded(app, acme.id)).length, 0);
  assert.equal((await recorded(app, theirs.id, mallory)).length, 0, 'never delivered across tenants');
  const unrouted = (await app.db.collection<RecordedInboundEvent>('integration_inbound_events').find({ state: 'unrouted' } as never)) as unknown as RecordedInboundEvent[];
  assert.equal(unrouted.length, 2);
  assert.ok(unrouted.every((event) => event.connectionId === null && event.reason === 'no_connection_for_account'));
});

test('delivery authorization: without integrations.inbound_events.deliver the event is recorded as denied and acknowledged, never delivered', async () => {
  const { app } = await services({ ...DEFAULT_GRANTS, 'integration:slack': ['webhooks.receive'] });
  const acme = await install(app, ACME);
  await inbound(app);
  const seen: RecordedInboundEvent[] = [];
  app.integrations!.onInboundEvent((event) => { seen.push(event); });
  slackSim.externalMessage(ACME, 'C0GENERAL', ALICE_SLACK, 'hello');
  assert.deepEqual(await slackSim.flushEvents(), [200]);
  assert.equal(seen.length, 0);
  const stored = await recorded(app, acme.id);
  assert.equal(stored.length, 1);
  assert.equal(stored[0]!.state, 'denied');
});

test('at least once: a listener failure fails the delivery, Slack retries the same event, and it is delivered then', async () => {
  const { app } = await services();
  const acme = await install(app, ACME);
  await inbound(app);
  let fail = true;
  const seen: string[] = [];
  app.integrations!.onInboundEvent((event) => { seen.push(event.eventId); if (fail) throw new Error('downstream unavailable'); });
  slackSim.externalMessage(ACME, 'C0GENERAL', ALICE_SLACK, 'retry me');
  assert.deepEqual(await slackSim.flushEvents(), [500]);
  assert.equal((await recorded(app, acme.id))[0]!.state, 'delivery_failed');
  fail = false;
  assert.equal(await slackSim.retryEvent(seen[0]!, 1), 200);
  const stored = await recorded(app, acme.id);
  assert.equal(stored.length, 1);
  assert.equal(stored[0]!.state, 'delivered');
  assert.equal(stored[0]!.deliveries, 2);
  assert.deepEqual(seen, [seen[0], seen[0]], 'the listener saw it twice: at least once, not exactly once');
});

test('interactions: a signed button click is routed, recorded and answered synchronously by the application; the response_url is not kept', async () => {
  const { app } = await services();
  const acme = await install(app, ACME);
  await inbound(app);
  app.integrations!.onInteraction('slack', (event) => {
    const action = (event.source as any).actions?.[0];
    return { status: 200, contentType: 'application/json', body: JSON.stringify({ text: `approved ${action?.value}` }) };
  });
  const answer = await slackSim.interact(ACME, ALICE_SLACK, { actionId: 'approve', value: 'PR-42', channel: 'C0GENERAL' });
  assert.equal(answer.status, 200);
  assert.deepEqual(JSON.parse(answer.body!), { text: 'approved PR-42' });
  const stored = await recorded(app, acme.id);
  assert.equal(stored.length, 1);
  assert.equal(stored[0]!.kind, 'interaction');
  assert.equal(stored[0]!.type, 'slack.block_actions');
  assert.equal(stored[0]!.state, 'delivered');
  assert.ok(!JSON.stringify(stored[0]!.source).includes('hooks.slack.com'), 'the response_url bearer URL is not stored');
  // An interaction from a workspace this application did not install is not answered by the application.
  const stranger = await slackSim.interact(GLOBEX, ALICE_SLACK, { actionId: 'approve', value: 'x' });
  assert.equal(stranger.status, 200);
  assert.equal(stranger.body, undefined);
});

test('withdrawn credentials: app_uninstalled moves every connection of that workspace to reauthorization_required; tokens_revoked only the named person', async () => {
  const { app } = await services();
  const acme = await install(app, ACME);
  const globex = await install(app, GLOBEX);
  const started = await app.invoke('integrations.connect', { provider: 'slack', owner: 'person', scopes: [SCOPES.searchRead] }, { principal: who(app, bob) }) as ConnectResult & { authorizationUrl: string };
  const consent = slackSim.consent(started.authorizationUrl, { team: GLOBEX, user: BOB_SLACK });
  const bobs = await app.invoke('integrations.callback', { state: consent.state, code: consent.code }, { principal: who(app, bob) }) as IntegrationConnectionView;
  await inbound(app);

  // Bob revokes his own token in Slack: Slack sends tokens_revoked naming him.
  slackSim.emit(GLOBEX, { type: 'tokens_revoked', tokens: { oauth: [BOB_SLACK] } });
  await slackSim.flushEvents();
  assert.equal((await connectionOf(app, bobs.id, bob)).state, 'reauthorization_required');
  assert.equal((await connectionOf(app, globex.id)).state, 'connected', 'the workspace installation is unaffected');

  slackSim.uninstall(ACME);
  await slackSim.flushEvents();
  assert.equal((await connectionOf(app, acme.id)).state, 'reauthorization_required');
  assert.equal((await connectionOf(app, globex.id)).state, 'connected');
});

test('signing-secret rotation is separate from token rotation: Slack switches at once, so an event in the gap is refused and Slack\'s retry (signed with the new secret) is accepted; the bot token is untouched', async () => {
  const { app, custody } = await services();
  const acme = await install(app, ACME);
  await inbound(app);
  const NEW = 'slack-signing-secret-NEW-0123456789';
  // The operator regenerates the secret in Slack's app settings (Slack signs with the new one from then on) ...
  slackSim.rotateSigningSecret(NEW);
  slackSim.externalMessage(ACME, 'C0GENERAL', ALICE_SLACK, 'during the gap');
  assert.deepEqual(await slackSim.flushEvents(), [401], 'custody still holds the old secret: refused, nothing recorded');
  assert.equal((await recorded(app, acme.id)).length, 0);
  // ... and stores it in custody (never in an application-readable record).
  await custody.store({ reference: { secretId: 'slack-signing-secret', tenantId: 'tenant-a' }, value: NEW, context: { tenantId: 'tenant-a', principalId: 'host', purpose: 'rotate', authorizationRef: 'seed' } });
  assert.equal(await slackSim.retryEvent(slackSim.deliveries.at(-1)!.eventId!, 1), 200);
  assert.equal((await recorded(app, acme.id)).length, 1);
  assert.equal((await call(app, 'identity.get', acme.id, {})).teamId, ACME, 'the bot token did not change');
  assert.ok(!JSON.stringify(await app.db.exportOperations()).includes(NEW));
});

test('a refused grant is discarded, never revoked: under the refuse policy Slack\'s cumulative scopes refuse a narrower reinstall without breaking the existing holder of the bot token', async () => {
  const { app } = await services(DEFAULT_GRANTS, { unrequestedScopePolicy: 'refuse' });
  const acme = await install(app, ACME, { scopes: [SCOPES.chatWrite, SCOPES.channelsRead] });
  // Another tenant installs the same Slack app into the same workspace asking for less: Slack answers the same bot
  // token with every scope granted so far, which the refuse policy rejects as scope expansion.
  await assert.rejects(install(app, ACME, { claims: mallory, scopes: [SCOPES.chatWrite] }), code('DENIED', 'scope_expansion'));
  assert.equal(slackSim.count((r) => r.method === 'auth.revoke'), 0, 'the shared token was not revoked');
  assert.equal((await call(app, 'identity.get', acme.id, {})).teamId, ACME);
});
