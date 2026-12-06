/**
 * Inbound provider verifiers (RFC 0001 §8): a provider that signs in its own format registers a
 * verifier with @appport/core's `webhooks.verify` shape, and the existing durable intake stays
 * around it: authorization, credential resolution, dedupe on `<provider>:<event id>`,
 * claim/lease, poison and operator retry. Refusals are recorded (gateway evidence and audit)
 * like AppPort's own. AppPort's scheme stays the default for providers without a verifier.
 * The Stripe-style and GitHub-style verifiers are test fixtures (tests/support/provider-verifiers.ts).
 */
import assert from 'node:assert/strict';
import { createHmac } from 'node:crypto';
import { mkdtemp, readFile, writeFile } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { Writable } from 'node:stream';
import test from 'node:test';

import {
  createFeltDbRuntime,
  FeltDbWebhookEndpointStore,
  FeltDbWebhookDeliveryStore,
  FeltDbWebhookAuditSink,
  FeltDbWebhookIntegrationStore,
  FeltDbInboundWebhookReplayStore,
  webhookAuditCollectionName,
  WebhookService,
} from '../src/_internal.js';
import { appport } from '../src/index.js';
import { runCli } from '../src/cli.js';
import { ServiceAuthorityError } from '../src/authority/errors.js';
import { evidenceCollectionName } from '../src/authority/evidence.js';
import type { InboundWebhookEvent } from '../src/webhooks/models.js';
import { principal as verified, testGateway, TestAuthority, TestCredentials } from './support/authority.js';
import { githubStyleHeaders, githubStyleVerifier, stripeStyleHeaders, stripeStyleVerifier } from './support/provider-verifiers.js';

const STRIPE_SECRET = 'whsec_stripe_fixture_current';
const STRIPE_NEXT = 'whsec_stripe_fixture_next';
const GITHUB_SECRET = 'github-fixture-secret';
const GITHUB_NEXT = 'github-fixture-secret-next';
const APPPORT_SECRET = 'whsec_appport_default';
const code = (expected: string, reason?: string) => (error: unknown) => error instanceof ServiceAuthorityError && error.code === expected && (reason === undefined || error.details.reason === reason);

async function fixture() {
  const runtime = createFeltDbRuntime({ mode: 'local', namespace: 'provider-verifiers', path: await mkdtemp(join(tmpdir(), 'appport-provider-verifiers-')) });
  const credentials = new TestCredentials();
  const refs = {
    stripe: credentials.put('stripe-signing', 'tenant-a', STRIPE_SECRET),
    // Rotation without downtime: one credential holding the next and the current secret.
    stripeRolling: credentials.put('stripe-signing-rolling', 'tenant-a', { signingSecrets: [STRIPE_NEXT, STRIPE_SECRET] }),
    stripeNext: credentials.put('stripe-signing-next', 'tenant-a', STRIPE_NEXT),
    github: credentials.put('github-signing', 'tenant-a', GITHUB_SECRET),
    githubRolling: credentials.put('github-signing-rolling', 'tenant-a', [GITHUB_NEXT, GITHUB_SECRET]),
    appport: credentials.put('appport-signing', 'tenant-a', APPPORT_SECRET),
    appportRolling: credentials.put('appport-signing-rolling', 'tenant-a', { signingSecrets: ['whsec_appport_next', APPPORT_SECRET] }),
  };
  const clock = { now: Date.now() };
  const service = new WebhookService({
    endpointStore: new FeltDbWebhookEndpointStore(runtime.db),
    deliveryStore: new FeltDbWebhookDeliveryStore(runtime.db),
    auditSink: new FeltDbWebhookAuditSink(runtime.db),
    integrationStore: new FeltDbWebhookIntegrationStore(runtime.db),
    replayStore: new FeltDbInboundWebhookReplayStore(runtime.db),
    authority: testGateway(runtime.db, { credentials }),
    inboundMaxAttempts: 2,
    now: () => new Date(clock.now),
  } as never);
  service.registerInboundVerifier('stripe', stripeStyleVerifier());
  service.registerInboundVerifier('github', githubStyleVerifier());
  const ops = verified({ principalId: 'ops', principalType: 'user', tenantId: 'tenant-a', credentialId: 'k' });
  const stripe = await service.registerIntegration({ provider: 'stripe', signingCredentialRef: refs.stripe }, ops);
  const github = await service.registerIntegration({ provider: 'github', signingCredentialRef: refs.github }, ops);
  const surface = await service.registerIntegration({ provider: 'surface', signingCredentialRef: refs.appport }, ops);
  const seen: InboundWebhookEvent[] = [];
  let behaviour: (event: InboundWebhookEvent) => Promise<unknown> = async () => 'handled';
  for (const provider of ['stripe', 'github', 'surface']) service.registerInboundHandler(provider, async ({ event }) => { seen.push(event); return behaviour(event); });
  const audit = async () => (await runtime.db.collection<{ type: string; integrationId?: string; reason?: string }>(webhookAuditCollectionName()).find({}));
  const evidence = async () => (await runtime.db.collection<{ capability: string; outcome: string; failureCode?: string }>(evidenceCollectionName()).find({ capability: 'webhooks.receive' }));
  const events = (integrationId: string) => service.listInboundEvents({ integrationId }, ops);
  const stripeEvent = (id: string, created = Math.floor(clock.now / 1000)) => JSON.stringify({ id, type: 'payment_intent.succeeded', created, data: { object: { amount: 1999, currency: 'eur', description: 'Café crème' } } });
  return {
    runtime, service, ops, refs, clock, seen, audit, evidence, events, stripe, github, surface, stripeEvent,
    set: (fn: typeof behaviour) => { behaviour = fn; },
    deliverStripe: (body: string | Uint8Array, secrets: readonly string[] = [STRIPE_SECRET], signedAt = new Date(clock.now)) =>
      service.receiveWebhook({ integrationId: stripe.id, rawBody: body, headers: stripeStyleHeaders(body, secrets, signedAt) }),
    deliverGithub: (delivery: string, body = JSON.stringify({ ref: 'refs/heads/main', delivery }), secret = GITHUB_SECRET) =>
      service.receiveWebhook({ integrationId: github.id, rawBody: Buffer.from(body), headers: githubStyleHeaders(body, secret, delivery) }),
    close: () => runtime.db.close(),
  };
}

test('Stripe-style: a valid event is accepted with its provider id and type; the handler runs as the integration', async () => {
  const f = await fixture();
  try {
    // Bytes, with non-ASCII text: the verifier is given them unchanged.
    const body = Buffer.from(f.stripeEvent('evt_1'), 'utf8');
    const result = await f.deliverStripe(body);
    assert.deepEqual([result.accepted, result.eventId, result.result], [true, 'stripe:evt_1', 'handled']);
    const [event] = f.seen;
    assert.deepEqual([event!.eventId, event!.providerEventId, event!.type, event!.provider], ['stripe:evt_1', 'evt_1', 'payment_intent.succeeded', 'stripe']);
    assert.equal((event!.payload as { data: { object: { description: string } } }).data.object.description, 'Café crème');
    const [stored] = await f.events(f.stripe.id);
    assert.deepEqual([stored!.eventId, stored!.state], ['stripe:evt_1', 'processed']);
    assert.ok((await f.evidence()).some((e) => e.outcome === 'succeeded'));
  } finally { await f.close(); }
});

test('Stripe-style: a duplicate is deduplicated on stripe:<event id>, even re-signed later with a fresh timestamp', async () => {
  const f = await fixture();
  try {
    const body = f.stripeEvent('evt_dup');
    await f.deliverStripe(body);
    f.clock.now += 60_000;
    await assert.rejects(f.deliverStripe(body), code('DENIED', 'replayed'));
    assert.equal(f.seen.length, 1, 'the handler ran once');
    assert.equal((await f.events(f.stripe.id)).length, 1);
  } finally { await f.close(); }
});

test('Stripe-style: a bad signature, a stale timestamp and a missing header are refused and recorded; nothing is stored', async () => {
  const f = await fixture();
  try {
    await assert.rejects(f.deliverStripe(f.stripeEvent('evt_forged'), ['whsec_attacker']), code('DENIED', 'invalid_signature'));
    await assert.rejects(f.deliverStripe(f.stripeEvent('evt_old'), [STRIPE_SECRET], new Date(f.clock.now - 10 * 60_000)), code('DENIED', 'stale_timestamp'));
    await assert.rejects(f.service.receiveWebhook({ integrationId: f.stripe.id, rawBody: f.stripeEvent('evt_unsigned'), headers: {} }), code('INVALID_REQUEST', 'missing_header'));
    // A tampered body under a valid signature for the original.
    const original = f.stripeEvent('evt_tamper');
    await assert.rejects(f.service.receiveWebhook({ integrationId: f.stripe.id, rawBody: original.replace('1999', '1'), headers: stripeStyleHeaders(original, [STRIPE_SECRET], new Date(f.clock.now)) }), code('DENIED', 'invalid_signature'));
    assert.equal(f.seen.length, 0);
    assert.deepEqual(await f.events(f.stripe.id), []);
    const rejected = (await f.audit()).filter((a) => a.type === 'webhook.inbound.rejected' && a.integrationId === f.stripe.id).map((a) => a.reason);
    assert.deepEqual(rejected.sort(), ['invalid_signature', 'invalid_signature', 'missing_header', 'stale_timestamp']);
    const outcomes = (await f.evidence()).map((e) => e.outcome).sort();
    assert.deepEqual(outcomes, ['denied', 'denied', 'denied', 'failed'], 'each refusal is in the gateway\'s evidence');
  } finally { await f.close(); }
});

test('Stripe-style: during a rotation both secrets are accepted; after it, only the new one', async () => {
  const f = await fixture();
  try {
    await f.service.rotateIntegrationCredential({ id: f.stripe.id, signingCredentialRef: f.refs.stripeRolling }, f.ops);
    assert.equal((await f.deliverStripe(f.stripeEvent('evt_old_secret'), [STRIPE_SECRET])).accepted, true, 'the previous secret still verifies');
    assert.equal((await f.deliverStripe(f.stripeEvent('evt_new_secret'), [STRIPE_NEXT])).accepted, true, 'the rotated secret verifies');
    assert.equal((await f.deliverStripe(f.stripeEvent('evt_both'), [STRIPE_NEXT, STRIPE_SECRET])).accepted, true, 'Stripe signs with both while rolling');
    await f.service.rotateIntegrationCredential({ id: f.stripe.id, signingCredentialRef: f.refs.stripeNext }, f.ops);
    await assert.rejects(f.deliverStripe(f.stripeEvent('evt_retired'), [STRIPE_SECRET]), code('DENIED', 'invalid_signature'));
    assert.equal((await f.deliverStripe(f.stripeEvent('evt_after'), [STRIPE_NEXT])).accepted, true);
  } finally { await f.close(); }
});

test('GitHub-style: accepted, deduplicated on github:<X-GitHub-Delivery>, bad signature refused and recorded, rotated secret accepted', async () => {
  const f = await fixture();
  try {
    const result = await f.deliverGithub('d-1');
    assert.deepEqual([result.accepted, result.eventId, f.seen[0]!.type, f.seen[0]!.providerEventId], [true, 'github:d-1', 'push', 'd-1']);
    await assert.rejects(f.deliverGithub('d-1'), code('DENIED', 'replayed'));
    await assert.rejects(f.deliverGithub('d-2', undefined, 'not-the-secret'), code('DENIED', 'invalid_signature'));
    await assert.rejects(f.service.receiveWebhook({ integrationId: f.github.id, rawBody: '{}', headers: { 'X-Hub-Signature-256': 'sha256=00' } }), code('INVALID_REQUEST', 'missing_header'));
    assert.equal(f.seen.length, 1);
    assert.ok((await f.audit()).some((a) => a.type === 'webhook.inbound.rejected' && a.integrationId === f.github.id && a.reason === 'invalid_signature'));
    // Rotation: a credential holding [next, current] accepts both.
    await f.service.rotateIntegrationCredential({ id: f.github.id, signingCredentialRef: f.refs.githubRolling }, f.ops);
    assert.equal((await f.deliverGithub('d-3', undefined, GITHUB_NEXT)).accepted, true);
    assert.equal((await f.deliverGithub('d-4', undefined, GITHUB_SECRET)).accepted, true);
    assert.deepEqual((await f.events(f.github.id)).map((e) => e.eventId).sort(), ['github:d-1', 'github:d-3', 'github:d-4']);
  } finally { await f.close(); }
});

test('GitHub-style: a poison event becomes dead after the attempt budget and runs again only after an operator releases github:<delivery>', async () => {
  const f = await fixture();
  try {
    f.set(async () => { throw new Error('cannot apply push'); });
    for (let i = 0; i < 2; i++) await assert.rejects(f.deliverGithub('d-poison'), /cannot apply push/);
    await assert.rejects(f.deliverGithub('d-poison'), code('DENIED', 'poisoned'));
    const [dead] = await f.service.listInboundEvents({ integrationId: f.github.id, state: 'dead' }, f.ops);
    assert.deepEqual([dead!.eventId, dead!.attempts], ['github:d-poison', 2]);
    f.set(async () => 'fixed');
    await f.service.retryInboundEvent({ integrationId: f.github.id, eventId: 'github:d-poison' }, f.ops);
    assert.equal((await f.deliverGithub('d-poison')).result, 'fixed');
    assert.ok((await f.audit()).some((a) => a.type === 'webhook.inbound.poisoned'));
  } finally { await f.close(); }
});

test('AppPort\'s scheme stays the default: a provider without a verifier is verified by X-AppPort headers (rotation too), and a provider-format delivery to it is refused', async () => {
  const f = await fixture();
  try {
    const body = JSON.stringify({ id: 'evt_a' });
    const sign = (secret: string, eventId: string) => { const timestamp = new Date(f.clock.now).toISOString(); return { 'x-appport-event-id': eventId, 'x-appport-timestamp': timestamp, 'x-appport-signature-v2': createHmac('sha256', secret).update(`${timestamp}.${body}`).digest('hex') }; };
    assert.deepEqual(await f.service.receiveWebhook({ integrationId: f.surface.id, rawBody: body, headers: sign(APPPORT_SECRET, 'evt_a') }), { accepted: true, eventId: 'evt_a', result: 'handled' });
    assert.equal(f.seen[0]!.providerEventId, undefined);
    await assert.rejects(f.service.receiveWebhook({ integrationId: f.surface.id, rawBody: body, headers: stripeStyleHeaders(body, [APPPORT_SECRET], new Date(f.clock.now)) }), code('INVALID_REQUEST'));
    // AppPort's scheme also accepts any secret a rolling credential holds.
    await f.service.rotateIntegrationCredential({ id: f.surface.id, signingCredentialRef: f.refs.appportRolling }, f.ops);
    assert.equal((await f.service.receiveWebhook({ integrationId: f.surface.id, rawBody: body, headers: sign('whsec_appport_next', 'evt_b') })).accepted, true);
    assert.equal((await f.service.receiveWebhook({ integrationId: f.surface.id, rawBody: Buffer.from(body), headers: sign(APPPORT_SECRET, 'evt_c') })).accepted, true, 'bytes work for the AppPort scheme too');
    // And a verifier is used only for its own provider: an AppPort-signed delivery to the Stripe integration is refused.
    await assert.rejects(f.service.receiveWebhook({ integrationId: f.stripe.id, rawBody: body, headers: sign(STRIPE_SECRET, 'evt_d') }), code('INVALID_REQUEST', 'missing_header'));
  } finally { await f.close(); }
});

test('a verifier that answers neither an event nor a refusal is refused as malformed; registration checks its shape', async () => {
  const f = await fixture();
  try {
    f.service.registerInboundVerifier('stripe', { verify: () => ({ id: '', type: 'x', occurredAt: 'never', payload: {} }) });
    await assert.rejects(f.deliverStripe(f.stripeEvent('evt_x')), code('INVALID_REQUEST', 'malformed'));
    assert.throws(() => f.service.registerInboundVerifier('Stripe', stripeStyleVerifier()), /lowercase/);
    assert.throws(() => f.service.registerInboundVerifier('stripe', {} as never), /verify/);
  } finally { await f.close(); }
});

test('appport({ inboundVerifiers }) verifies a provider delivery over HTTP from the exact bytes received', async () => {
  const path = await mkdtemp(join(tmpdir(), 'appport-provider-http-'));
  const sink = new Writable({ write(_chunk, _encoding, callback) { callback(); } });
  await runCli(['init', '--use', 'webhooks'], { stdout: sink, stderr: sink }, undefined, path);
  const configPath = join(path, 'appport.toml');
  await writeFile(configPath, (await readFile(configPath, 'utf8')).replace('port = 4100', 'port = 0'));
  const credentials = new TestCredentials();
  const ref = credentials.put('stripe-http', 'tenant-a', STRIPE_SECRET);
  const seen: InboundWebhookEvent[] = [];
  const application = await appport({
    config: configPath,
    path: join(path, '.state'),
    authorizer: new TestAuthority({ allowAll: true }),
    credentials,
    inboundVerifiers: { stripe: stripeStyleVerifier() },
    inbound: { stripe: ({ event }) => { seen.push(event); } },
  });
  try {
    if (!application.http) await application.start();
    const ops = verified({ principalId: 'ops', principalType: 'user', tenantId: 'tenant-a', credentialId: 'k' });
    const integration = await application.invoke('webhooks.integrations.register', { provider: 'stripe', signingCredentialRef: ref }, { principal: ops }) as { id: string };
    const body = Buffer.from(JSON.stringify({ id: 'evt_http', type: 'charge.refunded', created: Math.floor(Date.now() / 1000), note: 'naïve' }), 'utf8');
    const post = (headers: Record<string, string>) => fetch(`${application.http!.url}/_appport/webhooks/inbound/${integration.id}`, { method: 'POST', headers: { 'content-type': 'application/json', ...headers }, body });
    const accepted = await post(stripeStyleHeaders(body, [STRIPE_SECRET], new Date()));
    assert.equal(accepted.status, 202, await accepted.clone().text());
    assert.deepEqual(await accepted.json(), { accepted: true, eventId: 'stripe:evt_http' });
    assert.deepEqual(seen.map((e) => [e.eventId, e.type]), [['stripe:evt_http', 'charge.refunded']]);
    assert.equal((await post(stripeStyleHeaders(body, ['wrong'], new Date()))).status, 403, 'a bad signature is refused');
    // AppPort's own scheme over the same route (it was unreachable: the management router's JSON parser consumed the body).
    const surfaceRef = credentials.put('surface-http', 'tenant-a', APPPORT_SECRET);
    const surface = await application.invoke('webhooks.integrations.register', { provider: 'surface', signingCredentialRef: surfaceRef }, { principal: ops }) as { id: string };
    const timestamp = new Date().toISOString();
    const signed = await fetch(`${application.http!.url}/_appport/webhooks/inbound/${surface.id}`, { method: 'POST', body, headers: {
      'content-type': 'application/json', 'x-appport-event-id': 'evt_surface', 'x-appport-timestamp': timestamp,
      'x-appport-signature-v2': createHmac('sha256', APPPORT_SECRET).update(`${timestamp}.`).update(body).digest('hex'),
    } });
    assert.equal(signed.status, 202, await signed.clone().text());
  } finally { await application.close(); }
});
