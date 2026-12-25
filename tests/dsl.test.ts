import assert from 'node:assert/strict';
import { mkdtemp } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { writeFileSync } from 'node:fs';
import test from 'node:test';

import { AppPortConfigError, parseAppPortConfig, parseAppPortConfigText } from '../src/runtime/dsl.js';
import { createServices } from '../src/index.js';
import { TestAuthority } from './support/authority.js';

test('DSL: parse minimal configuration', async () => {
  const tempDir = await mkdtemp(join(tmpdir(), 'dsl-test-'));

  const config = `use api
use webhooks
use jobs
`;
  const configPath = join(tempDir, 'appport.toml');
  writeFileSync(configPath, config);

  const parsed = parseAppPortConfig(configPath);
  assert.equal(parsed.capabilities.api, true);
  assert.equal(parsed.capabilities.webhooks, true);
  assert.equal(parsed.capabilities.jobs, true);
});

test('DSL: parse files capability', async () => {
  const tempDir = await mkdtemp(join(tmpdir(), 'dsl-test-'));
  const configPath = join(tempDir, 'appport.toml');
  writeFileSync(configPath, 'use files\n');
  const parsed = parseAppPortConfig(configPath);
  assert.equal(parsed.capabilities.files, true);
  assert.equal(parsed.files.enabled, true);
});

test('DSL: parse with webhook events configuration', async () => {
  const tempDir = await mkdtemp(join(tmpdir(), 'dsl-test-'));

  const config = `use api
use jobs

[webhooks]
events = ["invoice.created", "invoice.paid"]
`;
  const configPath = join(tempDir, 'appport.toml');
  writeFileSync(configPath, config);

  const parsed = parseAppPortConfig(configPath);
  assert.equal(parsed.capabilities.webhooks, true);
  assert.deepEqual(parsed.webhooks.events.allowed, ['invoice.created', 'invoice.paid']);
});

test('DSL: parse with jobs max_attempts configuration', async () => {
  const tempDir = await mkdtemp(join(tmpdir(), 'dsl-test-'));

  const config = `use api
use jobs

[jobs]
max_attempts = 5
`;
  const configPath = join(tempDir, 'appport.toml');
  writeFileSync(configPath, config);

  const parsed = parseAppPortConfig(configPath);
  assert.equal(parsed.capabilities.jobs, true);
  assert.equal(parsed.jobs?.max_attempts, 5);
});

test('DSL: selective capability enablement', async () => {
  const tempDir = await mkdtemp(join(tmpdir(), 'dsl-test-'));

  const config = `use api
`;
  const configPath = join(tempDir, 'appport.toml');
  writeFileSync(configPath, config);

  const parsed = parseAppPortConfig(configPath);
  assert.equal(parsed.capabilities.api, true);
  assert.equal(parsed.capabilities.webhooks, false);
  assert.equal(parsed.capabilities.jobs, false);
});

test('DSL: parses capability block configuration', async () => {
  const tempDir = await mkdtemp(join(tmpdir(), 'dsl-test-'));
  const configPath = join(tempDir, 'appport.toml');
  writeFileSync(configPath, `use api {
  keys = true
}
`);

  const parsed = parseAppPortConfig(configPath);
  assert.equal(parsed.capabilities.api, true);
  assert.equal(parsed.api.keys.enabled, true);
  assert.equal(parsed.capabilities.webhooks, false);
});

test('DSL: section enables capability without use declaration', async () => {
  const tempDir = await mkdtemp(join(tmpdir(), 'dsl-test-'));

  const config = `use api

[jobs]
max_attempts = 3
`;
  const configPath = join(tempDir, 'appport.toml');
  writeFileSync(configPath, config);

  const parsed = parseAppPortConfig(configPath);
  assert.equal(parsed.capabilities.api, true);
  assert.equal(parsed.capabilities.jobs, true, 'jobs enabled by section presence');
  assert.equal(parsed.jobs?.max_attempts, 3);
});

test('DSL: unknown capability fails', async () => {
  const tempDir = await mkdtemp(join(tmpdir(), 'dsl-test-'));

  const config = `use api
use unknown_thing
`;
  const configPath = join(tempDir, 'appport.toml');
  writeFileSync(configPath, config);

  assert.throws(
    () => parseAppPortConfig(configPath),
    /invalid use/,
  );
});

test('DSL: invalid webhook events type fails', async () => {
  const tempDir = await mkdtemp(join(tmpdir(), 'dsl-test-'));

  const config = `use webhooks

[webhooks]
events = "not-an-array"
`;
  const configPath = join(tempDir, 'appport.toml');
  writeFileSync(configPath, config);

  assert.throws(
    () => parseAppPortConfig(configPath),
    /invalid webhooks.events/,
  );
});

test('DSL: invalid jobs max_attempts type fails', async () => {
  const tempDir = await mkdtemp(join(tmpdir(), 'dsl-test-'));

  const config = `use jobs

[jobs]
max_attempts = "five"
`;
  const configPath = join(tempDir, 'appport.toml');
  writeFileSync(configPath, config);

  assert.throws(
    () => parseAppPortConfig(configPath),
    /invalid jobs.execution.max_attempts/,
  );
});

test('DSL: invalid jobs max_attempts value fails', async () => {
  const tempDir = await mkdtemp(join(tmpdir(), 'dsl-test-'));

  const config = `use jobs

[jobs]
max_attempts = 0
`;
  const configPath = join(tempDir, 'appport.toml');
  writeFileSync(configPath, config);

  assert.throws(
    () => parseAppPortConfig(configPath),
    /invalid jobs.execution.max_attempts/,
  );
});

test('DSL: missing config file fails clearly', () => {
  const configPath = '/nonexistent/appport.toml';

  assert.throws(
    () => parseAppPortConfig(configPath),
    /Cannot read appport.toml/,
  );
});

test('DSL: a syntax error is an AppPortConfigError that names the file, the reason and the line', () => {
  const refused = (source: string, ...expected: RegExp[]) => assert.throws(() => parseAppPortConfigText(source, 'here/appport.toml'), (error: unknown) => {
    assert.ok(error instanceof AppPortConfigError, String(error));
    assert.equal(error.property, 'syntax');
    assert.equal(error.file, 'here/appport.toml');
    for (const pattern of [/^here\/appport\.toml: invalid syntax /, ...expected]) assert.match(error.message, pattern);
    return true;
  });
  refused('[http]\nport = nope\n', /2: +port = nope/);
  refused('[http]\nport = 1\nport = 2\n', /redefine/, /3: +port = 2/);
  refused('[http]\nport = 1\n[http]\nhost = "x"\n', /redefine/, /3: +\[http\]/);
  // Not TOML: a table that dotted keys defined cannot be opened again.
  refused('webhooks.delivery.retries = 2\n[webhooks]\nenabled = true\n', /redefine/, /2: +\[webhooks\]/);
  // Would lose digits as a number.
  refused('[http]\nport = 9007199254740993\n', /integer/, /2: +port = 9007199254740993/);
  refused(`x = ${'['.repeat(5_000)}${']'.repeat(5_000)}`, /nested/);
});

test('DSL: values keep their types, and dates, floats and __proto__ keys do no harm', () => {
  const parse = (source: string) => parseAppPortConfigText(source);
  assert.equal(parse('use api\r\n# note\r\n[http]\r\nport = 9_000 # x\r\n').http.port, 9000);
  assert.equal(parse('[http]\nport = 80.0\n').http.port, 80);
  assert.throws(() => parse('[http]\nport = 80.5\n'), /invalid http\.port \(80\.5\)/);
  assert.throws(() => parse('[http]\nport = 1979-05-27\n'), /invalid http\.port \("1979-05-27"\)/);
  assert.throws(() => parse('[cors]\norigins = ["a", 1]\n'), /invalid cors\.origins .*array of strings/);

  const hostile = parse('[__proto__]\npolluted = true\n[http.__proto__]\nport = 99\n[webhooks.__proto__]\nenabled = false\n');
  assert.equal(hostile.http.port, 8787, 'not read through the prototype');
  assert.equal(hostile.webhooks.enabled, true);
  assert.equal(({} as Record<string, unknown>).polluted, undefined);
  assert.equal(({} as Record<string, unknown>).port, undefined);
});

test('DSL: createServices accepts config option', async () => {
  const path = await mkdtemp(join(tmpdir(), 'dsl-services-test-'));
  const configPath = join(path, 'appport.toml');

  const config = `use api
use webhooks
use jobs
`;
  writeFileSync(configPath, config);

  const services = createServices({
    mode: 'local',
    namespace: 'dsl-test',
    path: join(path, '.feltdb'),
    config: configPath,
  });

  // Verify services are created
  assert.ok(services.apiKeys);
  assert.ok(services.webhooks);
  assert.ok(services.jobs);
});

test('DSL: programmatic API unchanged', async () => {
  const path = await mkdtemp(join(tmpdir(), 'dsl-compat-test-'));

  // Test that createServices still works without config
  const services = createServices({
    mode: 'local',
    namespace: 'dsl-compat-test',
    path: join(path, '.feltdb'),
  });

  assert.ok(services.apiKeys);
  assert.ok(services.webhooks);
  assert.ok(services.jobs);
  assert.ok(services.transaction);
});

test('DSL: atomic transaction works with DSL-configured services', async () => {
  const path = await mkdtemp(join(tmpdir(), 'dsl-transaction-test-'));
  const configPath = join(path, 'appport.toml');

  const config = `use api
use webhooks
use jobs
`;
  writeFileSync(configPath, config);

  const services = createServices({
    mode: 'local',
    namespace: 'dsl-transaction-test',
    path: join(path, '.feltdb'),
    config: configPath,
    authorizer: new TestAuthority({ allowAll: true }),
    webhookDestinationPolicy: { lookup: async () => [{ address: '93.184.216.34', family: 4 as const }] },
  });

  const tenantId = 'test-tenant';
  const principal = services.identify({ principalId: 'test', principalType: 'user', tenantId })!;

  // Pre-create webhook endpoint
  await services.webhooks.createWebhookEndpoint({
    url: 'https://example.com/webhook',
    events: ['test.event'],
    signingCredentialRef: 'credential-ref:whsec_dsl',
  }, principal);
  const emit = await services.authorize('webhooks.emit', principal, { type: 'webhook_event', attributes: { eventType: 'test.event' } });

  // Transaction should work
  let transactionExecuted = false;
  await services.transaction(async (tx) => {
    const endpoints = await services.webhooks.listWebhookEndpoints(tenantId);
    tx.queueWebhookDeliveries(
      endpoints.map((e) => e.id),
      {
        tenantId,
        type: 'test.event',
        payload: { test: true },
      },
      emit,
    );
    transactionExecuted = true;
  });

  assert.equal(transactionExecuted, true, 'transaction callback executed');

  // Verify webhook delivery was queued
  const deliveries = await services.webhooks.listWebhookDeliveries(tenantId);
  assert.equal(deliveries.length, 1, 'webhook delivery created in transaction');
});
