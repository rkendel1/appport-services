/**
 * RFC 0001 phase 4 baseline defects, each pinned by a test written before its fix:
 *  1. every invocable capability has an invoke() handler (four webhook integration ones had none);
 *  2. SERVICE_OWNED_COLLECTIONS covers every collection a service stores (secret metadata, file
 *     objects/uploads/usage and intelligence usage were missing), on every guarded path;
 *  3. an extension's db refuses service-owned collections and evidence;
 *  4. management pages carry a Content-Security-Policy that admits exactly their inline scripts and styles.
 */
import assert from 'node:assert/strict';
import { createHash, createHmac } from 'node:crypto';
import { mkdtemp, readFile, writeFile } from 'node:fs/promises';
import { createServer } from 'node:http';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import test from 'node:test';

import express from 'express';
import { createFeltDB, formatFlowSpec, parseFlowSpec, type StateFirstDB } from '@feltdb/core';

import {
  createFeltDbRuntime,
  FeltDbWebhookEndpointStore,
  FeltDbWebhookDeliveryStore,
  FeltDbWebhookAuditSink,
  FeltDbWebhookIntegrationStore,
  FeltDbInboundWebhookReplayStore,
  WebhookService,
  createConfigurationUiRouter,
} from '../src/_internal.js';
import { appport, createServices, createUiPages, defineServicesExtension } from '../src/index.js';
import { ServiceAuthorityError } from '../src/authority/errors.js';
import { SERVICE_CAPABILITY_MANIFEST } from '../src/authority/manifest.js';
import { SERVICE_OWNED_COLLECTIONS } from '../src/authority/reserved.js';
import { SERVICE_REQUIREMENTS } from '../src/contract/services-contract.js';
import { evidenceCollectionName } from '../src/authority/evidence.js';
import { renderManagementPage, renderManagementPageWithPolicy } from '../src/configuration/ui.js';
import { invokeService } from '../src/runtime/invoke.js';
import { principal as verified, testGateway, TestAuthority, TestCredentials } from './support/authority.js';
import { openStack } from './support/stack.js';

const code = (expected: string, reason?: string) => (error: unknown) => error instanceof ServiceAuthorityError && error.code === expected && (reason === undefined || error.details.reason === reason);

// ---------------------------------------------------------------------------
// 1. invoke() handlers
// ---------------------------------------------------------------------------

test('1: every invocable capability has an invoke() handler (none throws a TypeError)', async () => {
  const runtime = createFeltDbRuntime({ mode: 'local', namespace: 'invoke-handlers', path: await mkdtemp(join(tmpdir(), 'appport-invoke-handlers-')) });
  try {
    const gateway = testGateway(runtime.db);
    const caller = verified({ principalId: 'ops', principalType: 'user', tenantId: 'tenant-a', credentialId: 'k' });
    const missing: string[] = [];
    for (const capability of SERVICE_CAPABILITY_MANIFEST.filter((c) => c.invocable)) {
      // No service is enabled: every handler must refuse as a service error, never crash.
      const error = await invokeService({ gateway }, capability.name, {}, { principal: caller }).then(() => undefined, (e: unknown) => e);
      if (!(error instanceof ServiceAuthorityError)) missing.push(`${capability.name}: ${error instanceof Error ? `${error.name}: ${error.message}` : String(error)}`);
    }
    assert.deepEqual(missing, []);
  } finally { await runtime.db.close(); }
});

const SECRET = 'whsec_invoke_handlers';
const sign = (secret: string, body: string, eventId: string, at: Date) => {
  const timestamp = at.toISOString();
  return { 'x-appport-event-id': eventId, 'x-appport-timestamp': timestamp, 'x-appport-signature-v2': createHmac('sha256', secret).update(`${timestamp}.${body}`).digest('hex') };
};

async function inboundFixture(authority?: TestAuthority) {
  const runtime = createFeltDbRuntime({ mode: 'local', namespace: 'invoke-inbound', path: await mkdtemp(join(tmpdir(), 'appport-invoke-inbound-')) });
  const credentials = new TestCredentials();
  const ref = credentials.put('signing', 'tenant-a', SECRET);
  const rotatedRef = credentials.put('signing-2', 'tenant-a', 'whsec_rotated');
  const gateway = testGateway(runtime.db, { credentials, ...(authority ? { authorizer: authority } : {}) });
  const webhooks = new WebhookService({
    endpointStore: new FeltDbWebhookEndpointStore(runtime.db),
    deliveryStore: new FeltDbWebhookDeliveryStore(runtime.db),
    auditSink: new FeltDbWebhookAuditSink(runtime.db),
    integrationStore: new FeltDbWebhookIntegrationStore(runtime.db),
    replayStore: new FeltDbInboundWebhookReplayStore(runtime.db),
    authority: gateway,
    inboundMaxAttempts: 1,
  } as never);
  const ops = verified({ principalId: 'ops', principalType: 'user', tenantId: 'tenant-a', credentialId: 'k' });
  const integration = await webhooks.registerIntegration({ provider: 'surface', signingCredentialRef: ref }, ops);
  return { runtime, gateway, webhooks, ops, integration, rotatedRef, close: () => runtime.db.close() };
}

test('1: webhooks.integrations.read/.remove/.rotate and webhooks.inbound.retry invoke the same service methods as the management routes', async () => {
  const f = await inboundFixture();
  try {
    const services = { gateway: f.gateway, webhooks: f.webhooks };
    const invoke = (capability: string, input: Record<string, unknown>) => invokeService(services, capability, input, { principal: f.ops });

    const listed = await invoke('webhooks.integrations.read', {}) as Array<{ id: string; signingCredentialRef: string }>;
    assert.deepEqual(listed.map((i) => i.id), [f.integration.id]);
    assert.ok(!JSON.stringify(listed).includes(SECRET));

    // A poisoned event, listed through the read capability, then released through inbound.retry.
    f.webhooks.registerInboundHandler('surface', async () => { throw new Error('broken'); });
    const body = JSON.stringify({ id: 'evt_1' });
    await assert.rejects(f.webhooks.receiveWebhook({ integrationId: f.integration.id, rawBody: body, headers: sign(SECRET, body, 'evt_1', new Date()) }), /broken/);
    const events = await invoke('webhooks.integrations.read', { integrationId: f.integration.id }) as Array<{ eventId: string; state: string }>;
    assert.deepEqual(events.map((e) => [e.eventId, e.state]), [['evt_1', 'dead']]);
    const released = await invoke('webhooks.inbound.retry', { integrationId: f.integration.id, eventId: 'evt_1' }) as { state: string };
    assert.equal(released.state, 'failed');

    const rotated = await invoke('webhooks.integrations.rotate', { id: f.integration.id, signingCredentialRef: f.rotatedRef }) as { signingCredentialRef: string };
    assert.equal(rotated.signingCredentialRef, f.rotatedRef);
    const removed = await invoke('webhooks.integrations.remove', { id: f.integration.id }) as { disabledAt?: string };
    assert.equal(typeof removed.disabledAt, 'string');

    // Each went through the gateway: one allow-evidence record per capability.
    const evidence = await f.runtime.db.collection<{ capability: string; outcome: string }>(evidenceCollectionName()).find({});
    for (const capability of ['webhooks.integrations.read', 'webhooks.inbound.retry', 'webhooks.integrations.rotate', 'webhooks.integrations.remove']) {
      assert.ok(evidence.some((e) => e.capability === capability && e.outcome === 'succeeded'), `${capability} recorded evidence`);
    }
  } finally { await f.close(); }
});

test('1: the new handlers are authorized per capability: read does not allow remove, rotate or retry', async () => {
  const authority = new TestAuthority();
  await authority.grant({ subject: 'ops', capability: 'webhooks.integrations.register', tenantId: 'tenant-a' });
  await authority.grant({ subject: 'viewer', capability: 'webhooks.integrations.read', tenantId: 'tenant-a' });
  const f = await inboundFixture(authority);
  try {
    const viewer = verified({ principalId: 'viewer', principalType: 'user', tenantId: 'tenant-a', credentialId: 'k' });
    const invoke = (capability: string, input: Record<string, unknown>) => invokeService({ gateway: f.gateway, webhooks: f.webhooks }, capability, input, { principal: viewer });
    assert.equal((await invoke('webhooks.integrations.read', {}) as unknown[]).length, 1);
    await assert.rejects(invoke('webhooks.integrations.remove', { id: f.integration.id }), code('DENIED'));
    await assert.rejects(invoke('webhooks.integrations.rotate', { id: f.integration.id, signingCredentialRef: f.rotatedRef }), code('DENIED'));
    await assert.rejects(invoke('webhooks.inbound.retry', { integrationId: f.integration.id, eventId: 'x' }), code('DENIED'));
    // Required inputs are checked before anything else.
    await assert.rejects(invoke('webhooks.integrations.remove', {}), code('INVALID_REQUEST'));
  } finally { await f.close(); }
});

// ---------------------------------------------------------------------------
// 2. SERVICE_OWNED_COLLECTIONS
// ---------------------------------------------------------------------------

const NEWLY_RESERVED = ['Secrets', 'SecretVersions', 'SecretAuditEvents', 'intelligence_usage', 'file_objects', 'file_object_chunks', 'file_uploads', 'file_usage'];

test('2: every collection a service stores is service-owned, including secret metadata, file objects/uploads/usage and intelligence usage', () => {
  const stored = new Set([...Object.values(SERVICE_REQUIREMENTS).flatMap((r) => r.collections), evidenceCollectionName()]);
  assert.deepEqual([...stored].filter((name) => !SERVICE_OWNED_COLLECTIONS.has(name)).sort(), []);
  for (const name of NEWLY_RESERVED) assert.ok(SERVICE_OWNED_COLLECTIONS.has(name), name);
});

test('2: application code cannot write the newly reserved collections through state.collection or transactions', async () => {
  const stack = await openStack({ authorizer: new TestAuthority({ allowAll: true }) });
  try {
    for (const name of NEWLY_RESERVED) {
      await assert.rejects(stack.services.transaction(async (tx) => {
        await tx.collection(name).insert({ id: 'forged', tenantId: 'tenant-a' }, 'forged');
      }), code('DENIED', 'reserved_collection'), `tx.collection(${name})`);
      await assert.rejects(stack.services.transaction(async (tx) => {
        tx.addOperation({ collection: name, id: 'forged', value: { tenantId: 'tenant-a' } });
      }), code('DENIED', 'reserved_collection'), `tx.addOperation(${name})`);
    }
  } finally { await stack.close(); }

  // The appport() runtime's application state (appport.ts: runtime.db.collection behind assertApplicationCollection).
  const path = await mkdtemp(join(tmpdir(), 'appport-reserved-state-'));
  await writeFile(join(path, 'appport.toml'), 'use api\n');
  const flow = parseFlowSpec(await readFile(new URL('../../appport.flow', import.meta.url), 'utf8'));
  flow.collections = flow.collections.filter((c) => ['ApiKeys', 'ApiKeyPrefixes', 'ApiKeyAuditEvents'].includes(c.name));
  await writeFile(join(path, 'feltdb.flow'), formatFlowSpec(flow));
  const application = await appport({ config: join(path, 'appport.toml'), mode: 'local', namespace: 'reserved-state', path: join(path, '.feltdb') });
  try {
    for (const name of NEWLY_RESERVED) {
      assert.throws(() => application.state.collection(name), code('DENIED', 'reserved_collection'), `state.collection(${name})`);
      assert.throws(() => application.state.subscribe(name, () => undefined), code('DENIED', 'reserved_collection'), `state.subscribe(${name})`);
    }
    await application.state.collection<{ id: string }>('AppNotes').insert({ id: 'ok' }, 'ok');
  } finally { await application.close(); }
});

// ---------------------------------------------------------------------------
// 3. Extension db
// ---------------------------------------------------------------------------

test('3: an extension\'s db refuses service-owned collections and evidence on every write path; its own collections work', async () => {
  const hostDb = createFeltDB({ namespace: `ext-guard-${crypto.randomUUID()}`, memory: true } as never) as StateFirstDB;
  const probe = defineServicesExtension({ id: 'probe', capabilities: [{ name: 'probe.write', operation: 'write', effect: 'consequential', resource: 'probe' }] });
  const services = createServices({ db: hostDb, authorizer: new TestAuthority({ allowAll: true }), extensions: [probe] });
  try {
    const db = services.extensions[0]!.context.db;
    const reserved = (fn: () => unknown) => assert.throws(fn, code('DENIED', 'reserved_collection'));
    const reservedAsync = (fn: () => Promise<unknown>) => assert.rejects(fn, code('DENIED', 'reserved_collection'));
    for (const name of ['api_keys', 'Secrets', 'file_objects', evidenceCollectionName()]) {
      reserved(() => db.collection(name));
      await reservedAsync(() => db.transaction((tx) => { tx.collection(name).set('forged', { id: 'forged' } as never); }));
      await reservedAsync(() => db.transaction({ operations: [{ collection: name, id: 'forged', value: { id: 'forged' } }] }));
      await reservedAsync(() => db.query({ collection: name, limit: 1 }));
      await reservedAsync(() => db.acquire(name, 'forged'));
      await reservedAsync(() => db.search(name, 'x'));
    }
    // Raw operation replay would bypass every collection check: refused outright.
    await reservedAsync(() => db.applyOperations([]));
    await reservedAsync(() => db.synchronizeWith(hostDb));
    assert.deepEqual(await hostDb.collection(evidenceCollectionName()).find({ id: 'forged' }), [], 'no forged evidence reached the host');

    // The extension's own collections, on the host instance.
    await db.collection<{ id: string; text: string }>('ext_probe').insert({ id: 'one', text: 'hi' }, 'one');
    await db.transaction((tx) => { tx.collection('ext_probe').set('two', { id: 'two', text: 'there' }); });
    assert.deepEqual((await hostDb.collection<{ id: string }>('ext_probe').find({})).map((r) => r.id).sort(), ['one', 'two']);
    // The gateway it was given still records evidence for its capability (the service's own path).
    const caller = verified({ principalId: 'alice', principalType: 'user', tenantId: 'tenant-a', credentialId: 'k' });
    await services.extensions[0]!.context.gateway.execute('probe.write', caller, { type: 'probe', tenantId: 'tenant-a' }, { service: 'probe' }, async () => 'done');
    assert.ok((await hostDb.collection<{ capability: string }>(evidenceCollectionName()).find({})).some((e) => e.capability === 'probe.write'));
  } finally { await services.apiKeys.close(); }
});

// ---------------------------------------------------------------------------
// 4. Content-Security-Policy
// ---------------------------------------------------------------------------

const sha256 = (text: string) => `'sha256-${createHash('sha256').update(text, 'utf8').digest('base64')}'`;
const directives = (policy: string) => new Map(policy.split(';').map((d) => d.trim()).filter(Boolean).map((d) => { const [name, ...values] = d.split(/\s+/); return [name!, values]; }));

test('4: every management page is served with a CSP that admits exactly its own inline scripts and styles', async () => {
  const app = express();
  app.use(createConfigurationUiRouter({ basePath: 'https://services.example.com/admin' }));
  const server = createServer(app);
  await new Promise<void>((resolve) => server.listen(0, '127.0.0.1', resolve));
  const address = server.address();
  const base = `http://127.0.0.1:${typeof address === 'object' && address ? address.port : 0}`;
  try {
    for (const page of createUiPages()) {
      const response = await fetch(`${base}${page.route}`);
      const policy = response.headers.get('content-security-policy');
      assert.ok(policy, `${page.route}: has a Content-Security-Policy`);
      assert.doesNotMatch(policy, /unsafe-inline|unsafe-eval|\*/, `${page.route}: no unsafe-inline, unsafe-eval or wildcard`);
      const d = directives(policy);
      assert.deepEqual(d.get('default-src'), ["'none'"]);
      assert.deepEqual(d.get('object-src'), ["'none'"]);
      assert.deepEqual(d.get('base-uri'), ["'none'"]);
      assert.deepEqual(d.get('frame-ancestors'), ["'none'"]);
      assert.deepEqual(d.get('connect-src'), ["'self'", 'https://services.example.com'], 'API requests reach this origin and the basePath origin');
      const html = await response.text();
      const scripts = [...html.matchAll(/<script>([\s\S]*?)<\/script>/g)].map((m) => m[1]!);
      const styles = [...html.matchAll(/<style>([\s\S]*?)<\/style>/g)].map((m) => m[1]!);
      assert.ok(scripts.length >= 2 && styles.length === 1);
      assert.deepEqual([...(d.get('script-src') ?? [])].sort(), scripts.map(sha256).sort(), `${page.route}: script-src is the hashes of its executable inline scripts`);
      assert.deepEqual(d.get('style-src'), styles.map(sha256), `${page.route}: style-src is the hash of its stylesheet`);
    }
  } finally {
    await new Promise<void>((resolve) => server.close(() => resolve()));
  }
});

test('4: an extension page\'s script is admitted by its own hash; a script injected into the page would not be', () => {
  const extension = defineServicesExtension({
    id: 'csp-probe',
    capabilities: [{ name: 'csp-probe.read', operation: 'read', effect: 'observation', resource: 'csp_probe' }],
    pages: [{ id: 'csp-probe', title: 'Probe', route: '/csp-probe', order: 90, description: 'probe', capabilities: ['csp-probe.read'], script: 'window.AppPortServicesPages = window.AppPortServicesPages || {};' }],
  });
  const pages = createUiPages(undefined, { extensions: [extension] });
  const page = pages.find((p) => p.id === 'csp-probe')!;
  const { html, contentSecurityPolicy } = renderManagementPageWithPolicy(page, pages);
  assert.equal(html, renderManagementPage(page, pages), 'the same document as before');
  const scriptSrc = directives(contentSecurityPolicy).get('script-src') ?? [];
  assert.ok(scriptSrc.includes(sha256(extension.pages![0]!.script)));
  assert.ok(!scriptSrc.includes(sha256('alert(1)')));
  assert.equal(directives(contentSecurityPolicy).get('connect-src')?.join(' '), "'self'", 'a root-relative page talks to its own origin only');
});
