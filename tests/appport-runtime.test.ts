import assert from 'node:assert/strict';
import { mkdtemp, readFile, writeFile } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import test from 'node:test';
import { formatFlowSpec, parseFlowSpec } from '@feltdb/core';

import { appport, CapabilityNotDeclaredError, createCapabilityPlan, parseAppPortConfig } from '../src/index.js';
import { runCli } from '../src/cli.js';
import { Writable } from 'node:stream';
import { TestAuthority } from './support/authority.js';

async function writeFlow(path: string, collections: readonly string[]): Promise<void> {
  const template = await readFile(new URL('../../appport.flow', import.meta.url), 'utf8');
  const flow = parseFlowSpec(template);
  flow.collections = flow.collections.filter((collection) =>
    collections.includes(collection.name));
  await writeFile(join(path, 'feltdb.flow'), formatFlowSpec(flow));
}

test('appport contract initializes only declared capabilities', async () => {
  const path = await mkdtemp(join(tmpdir(), 'appport-runtime-api-'));
  const config = join(path, 'appport.toml');
  await writeFile(config, 'use api\n');
  await writeFlow(path, ['ApiKeys', 'ApiKeyPrefixes', 'ApiKeyAuditEvents']);

  const application = await appport({
    config,
    mode: 'local',
    namespace: 'runtime-api',
    path: join(path, '.feltdb'),
  });

  assert.deepEqual(application.plan.capabilities, ['api']);
  assert.ok(application.api.keys);
  assert.throws(() => application.state.collection('api_keys'), /owned by AppPort Services/);
  assert.throws(() => application.webhooks, CapabilityNotDeclaredError);
  assert.throws(() => application.jobs, CapabilityNotDeclaredError);
  await application.close();
});

test('capability plan is deterministic regardless of declaration order', async () => {
  const path = await mkdtemp(join(tmpdir(), 'appport-runtime-plan-'));
  const config = join(path, 'appport.toml');
  await writeFile(config, 'use jobs\nuse api\n');

  const plan = createCapabilityPlan(parseAppPortConfig(config));
  assert.deepEqual(plan.capabilities, ['api', 'jobs']);
});

test('use api block configures the API keys sub-capability', async () => {
  const path = await mkdtemp(join(tmpdir(), 'appport-runtime-api-block-'));
  const config = join(path, 'appport.toml');
  await writeFile(config, 'use api {\n  keys = false\n}\n');
  await writeFlow(path, ['ApiKeys', 'ApiKeyPrefixes', 'ApiKeyAuditEvents']);

  const application = await appport({
    config,
    mode: 'local',
    namespace: 'runtime-api-block',
    path: join(path, '.feltdb'),
  });

  assert.deepEqual(application.plan.capabilities, ['api']);
  assert.throws(() => application.api.keys, CapabilityNotDeclaredError);
  await application.close();
});

test('transaction helpers reject undeclared infrastructure', async () => {
  const path = await mkdtemp(join(tmpdir(), 'appport-runtime-transaction-'));
  const config = join(path, 'appport.toml');
  await writeFile(config, 'use api\n');
  await writeFlow(path, ['ApiKeys', 'ApiKeyPrefixes', 'ApiKeyAuditEvents']);
  const application = await appport({
    config,
    mode: 'local',
    namespace: 'runtime-transaction',
    path: join(path, '.feltdb'),
  });

  await assert.rejects(
    application.transaction(async (tx) => {
      tx.queueJob({ tenantId: 'tenant-a', type: 'hidden', payload: {} }, undefined as never);
    }),
    CapabilityNotDeclaredError,
  );
  await application.close();
});

test('appport requires the authoritative feltdb.flow beside appport.toml', async () => {
  const path = await mkdtemp(join(tmpdir(), 'appport-runtime-no-flow-'));
  const config = join(path, 'appport.toml');
  await writeFile(config, 'use api\n');

  await assert.rejects(appport({ config, memory: true }), /Cannot read authoritative feltdb\.flow/);
});

test('appport rejects disagreement between appport.toml and feltdb.flow', async () => {
  const path = await mkdtemp(join(tmpdir(), 'appport-runtime-flow-mismatch-'));
  const config = join(path, 'appport.toml');
  await writeFile(config, 'use api\n');
  await writeFile(join(path, 'feltdb.flow'), 'flow_version 1\n\napp mismatch {}\n');

  await assert.rejects(appport({ config, memory: true }), /missing collections required by "use api"/);
});

test('generated contract materializes HTTP, state, events, identity, and lifecycle defaults', async () => {
  const path = await mkdtemp(join(tmpdir(), 'appport-runtime-generated-'));
  const sink = new Writable({ write(_chunk, _encoding, callback) { callback(); } });
  await runCli(['init', '--use', 'api,jobs,webhooks'], { stdout: sink, stderr: sink }, undefined, path);
  const configPath = join(path, 'appport.toml');
  const source = (await readFile(configPath, 'utf8'))
    .replace('port = 4100', 'port = 0')
    .replace('[authorization]\nenabled = true', '[authorization]\nenabled = false');
  await writeFile(configPath, source);
  const application = await appport({
    config: configPath,
    path: join(path, '.state'),
    routes: { 'POST /echo': ({ body, tenantId }) => ({ body, tenantId }) },
    jobs: { 'example.process': async () => undefined },
  });

  assert.ok(application.http);
  assert.equal('runtime' in application.api.keys, false);
  assert.equal(application.contract.state.namespace, application.contract.application.name);
  assert.equal(Object.isFrozen(application.contract), true);
  const health = await fetch(`${application.http?.url}/_appport/health`).then((response) => response.json()) as { ok: boolean };
  assert.equal(health.ok, true);
  const discovery = await fetch(`${application.http?.url}/_appport/capabilities`).then((response) => response.json()) as Array<{ id: string; runtimeMounted: boolean }>;
  assert.equal(discovery.find((capability) => capability.id === 'apikeys')?.runtimeMounted, true);
  assert.equal(discovery.find((capability) => capability.id === 'jobs')?.runtimeMounted, true);
  assert.equal(discovery.find((capability) => capability.id === 'webhooks')?.runtimeMounted, true);
  assert.equal(discovery.find((capability) => capability.id === 'runtime-events')?.runtimeMounted, true);
  assert.equal(discovery.find((capability) => capability.id === 'configuration')?.runtimeMounted, false);
  assert.equal((await fetch(`${application.http?.url}/_appport/capabilities`, { method: 'POST' })).status, 405);
  assert.deepEqual(application.overview().discovery, application.discovery);
  const echo = await fetch(`${application.http?.url}/echo`, { method: 'POST', headers: { 'content-type': 'application/json' }, body: JSON.stringify({ value: 1 }) }).then((response) => response.json()) as { tenantId: string; body: unknown };
  assert.equal(echo.tenantId, 'development');
  assert.deepEqual(echo.body, { value: 1 });
  const received: number[] = [];
  const subscription = application.events.subscribe((event) => received.push(event.id), { tenantId: 'development' });
  application.events.publish('example.created', { id: 'one' }, 'development');
  application.events.publish('example.created', { id: 'two' }, 'development');
  subscription.close();
  assert.deepEqual(received, [1, 2]);
  await application.state.collection<{ id: string; value: number }>('Example').insert({ id: 'one', value: 1 }, 'one');
  assert.equal((await application.state.collection<{ id: string; value: number }>('Example').get('one'))?.value, 1);
  await application.close();
});

test('files capability and schedules facade are exposed through appport', async () => {
  const path = await mkdtemp(join(tmpdir(), 'appport-runtime-files-'));
  const config = join(path, 'appport.toml');
  await writeFile(config, 'use jobs\nuse files\n');
  await writeFlow(path, ['Jobs', 'JobSchedules', 'JobAuditEvents', 'Files', 'FileAuditEvents']);
  const application = await appport({
    config,
    mode: 'local',
    namespace: 'runtime-files',
    path: join(path, '.feltdb'),
  });
  assert.ok(application.schedules);
  assert.ok(application.files);
  await application.close();
});

test('unmanaged lifecycle exposes explicit idempotent start and close', async () => {
  const path = await mkdtemp(join(tmpdir(), 'appport-runtime-unmanaged-'));
  const sink = new Writable({ write(_chunk, _encoding, callback) { callback(); } });
  await runCli(['init', '--use', 'api'], { stdout: sink, stderr: sink }, undefined, path);
  const configPath = join(path, 'appport.toml');
  const source = (await readFile(configPath, 'utf8'))
    .replace('port = 4100', 'port = 0')
    .replace('[authorization]\nenabled = true', '[authorization]\nenabled = false')
    .replace('[lifecycle]\nmanaged = true', '[lifecycle]\nmanaged = false');
  await writeFile(configPath, source);
  const application = await appport({ config: configPath });
  assert.equal(application.http, undefined);
  await application.start();
  await application.start();
  assert.ok(application.http);
  await application.close();
  await application.close();
});

test('standalone HTTP runtime composes the supported API-key management contract', async () => {
  const path = await mkdtemp(join(tmpdir(), 'appport-runtime-management-'));
  const sink = new Writable({ write(_chunk, _encoding, callback) { callback(); } });
  await runCli(['init', '--use', 'api'], { stdout: sink, stderr: sink }, undefined, path);
  const configPath = join(path, 'appport.toml');
  const source = (await readFile(configPath, 'utf8'))
    .replace('port = 4100', 'port = 0')
    .replace('[lifecycle]\nmanaged = true', '[lifecycle]\nmanaged = false');
  await writeFile(configPath, source);
  const authorizer = new TestAuthority();
  await authorizer.grant({ subject: 'bootstrap', capability: 'apikeys.create' });
  const application = await appport({ config: configPath, path: join(path, '.state'), authorizer });
  const bootstrap = application.gateway.identify({ principalId: 'bootstrap', principalType: 'operator', tenantId: 'tenant-a' })!;
  const administrator = await application.api.keys.createApiKey({ name: 'standalone administrator' }, bootstrap);
  // The key identifies the administrator; AuthBoundry grants what it may do.
  for (const capability of ['apikeys.read', 'apikeys.create', 'apikeys.revoke']) await authorizer.grant({ subject: administrator.id, capability });

  await application.start();
  try {
    const headers = { authorization: `Bearer ${administrator.secret}`, 'content-type': 'application/json' };
    const creation = await fetch(`${application.http?.url}/_appport/api/keys`, {
      method: 'POST', headers, body: JSON.stringify({ name: 'worker' }),
    });
    assert.equal(creation.status, 201);
    const created = await creation.json() as { id: string; secret: string };
    assert.match(created.secret, /^app_live_/);

    const listed = await fetch(`${application.http?.url}/_appport/api/keys`, { headers }).then((response) => response.json()) as { id: string; secret?: string; secretHash?: string }[];
    assert.equal(listed.some((key) => key.id === created.id), true);
    assert.equal(listed.some((key) => key.secret !== undefined || key.secretHash !== undefined), false);

    // The worker key authenticates but has no AuthBoundry grant: its identity grants nothing.
    const worker = await fetch(`${application.http?.url}/_appport/api/keys`, { headers: { authorization: `Bearer ${created.secret}` } });
    assert.equal(worker.status, 403);
    assert.equal(((await worker.json()) as { error: { code: string } }).error.code, 'DENIED');

    const revoked = await fetch(`${application.http?.url}/_appport/api/keys/${created.id}`, { method: 'DELETE', headers });
    assert.equal(revoked.status, 204);
  } finally {
    await application.close();
  }
});

test('standalone HTTP runtime serves webhook delivery reads and inbound integration management', async () => {
  const path = await mkdtemp(join(tmpdir(), 'appport-runtime-webhooks-'));
  const sink = new Writable({ write(_chunk, _encoding, callback) { callback(); } });
  await runCli(['init', '--use', 'api,webhooks'], { stdout: sink, stderr: sink }, undefined, path);
  const configPath = join(path, 'appport.toml');
  const source = (await readFile(configPath, 'utf8'))
    .replace('port = 4100', 'port = 0')
    .replace('[lifecycle]\nmanaged = true', '[lifecycle]\nmanaged = false');
  await writeFile(configPath, source);
  const authorizer = new TestAuthority();
  await authorizer.grant({ subject: 'bootstrap', capability: 'apikeys.create' });
  const application = await appport({ config: configPath, path: join(path, '.state'), authorizer });
  const bootstrap = application.gateway.identify({ principalId: 'bootstrap', principalType: 'operator', tenantId: 'tenant-a' })!;
  const administrator = await application.api.keys.createApiKey({ name: 'standalone administrator' }, bootstrap);
  await application.start();
  try {
    const url = `${application.http?.url}/_appport/webhooks`;
    const headers = { authorization: `Bearer ${administrator.secret}`, 'content-type': 'application/json' };
    const body = JSON.stringify({ provider: 'pipedrive', signingCredentialRef: 'credential-ref:pipedrive-signing' });

    // Mounted, and still default-deny.
    assert.equal((await fetch(`${url}/deliveries`, { headers })).status, 403);
    assert.equal((await fetch(`${url}/integrations`, { method: 'POST', headers, body })).status, 403);

    for (const capability of ['webhooks.deliveries.read', 'webhooks.integrations.register', 'webhooks.integrations.read']) await authorizer.grant({ subject: administrator.id, capability });
    assert.equal((await fetch(`${url}/deliveries`, { headers })).status, 200);
    assert.equal((await fetch(`${url}/integrations`, { method: 'POST', headers, body })).status, 201);
    const listed = await fetch(`${url}/integrations`, { headers });
    assert.equal(listed.status, 200);
    assert.match(await listed.text(), /pipedrive/);
    assert.equal(typeof application.webhooks.registerIntegration, 'function');
  } finally {
    await application.close();
  }
});
