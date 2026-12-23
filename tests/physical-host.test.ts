/**
 * Hosted providers: one that declares no connections is started once by the host with credentials from custody, and
 * every call is AuthBoundry's to decide. Proven with the real @appport/physical provider (providers/physical) over a
 * real Mosquitto broker and an HTTP gateway simulator.
 */
import assert from 'node:assert/strict';
import { after, before, test } from 'node:test';

import { createServices, IntegrationError, isServiceAuthorityError, type AppPortServices, type PrincipalClaims, type ProviderDescriptor } from '../src/index.js';
import { registerProvider } from '../src/integrations/registry.js';
import { physical, type PhysicalConfiguration } from '../providers/physical/src/index.js';
import { Broker, PROVIDER_CREDENTIAL } from '../providers/physical/test/support/broker.js';
import { HttpGateway, MqttPump } from '../providers/physical/test/support/device.js';
import { httpPlant, mqttPlant, until } from '../providers/physical/test/support/harness.js';
import { TestAuthority } from './support/authority.js';
import { MemoryCustody } from './support/custody.js';
import { testCalendarProvider } from './support/oauth-provider.js';

const REF = 'credential-ref:plant-connection' as const;
const HOST = 'service:plant-app';
const operator: PrincipalClaims = { principalId: 'olga', principalType: 'host_session', tenantId: 'acme' };
const viewer: PrincipalClaims = { principalId: 'vic', principalType: 'host_session', tenantId: 'acme' };
const agent: PrincipalClaims = { principalId: 'eve', principalType: 'agent', tenantId: 'acme' };
const outsider: PrincipalClaims = { principalId: 'olga', principalType: 'host_session', tenantId: 'globex' };
const gatewayId: PrincipalClaims = { principalId: 'gateway-1', principalType: 'host_session', tenantId: 'acme' };

let broker: Broker;
const gateway = new HttpGateway();
before(async () => { broker = await Broker.start(); await gateway.up(); });
after(async () => { await broker.stop(); await gateway.down(); });

const inAcme = (config: PhysicalConfiguration): PhysicalConfiguration => ({ ...config, resources: config.resources.map((r) => ({ ...r, tenant: 'acme' })) });

async function scene(config: PhysicalConfiguration, secret: string, options: { db?: AppPortServices['db']; authority?: TestAuthority } = {}) {
  const authority = options.authority ?? new TestAuthority();
  if (!options.authority) {
    await authority.grant({ subject: HOST, capability: 'integrations.providers.start', attributes: { credentialRef: REF } });
    for (const capability of ['physical.resources.list', 'physical.resources.state', 'physical.events.read', 'integrations.providers.read', 'integrations.calls.read']) for (const subject of ['olga', 'vic', 'eve']) await authority.grant({ subject, capability });
    // One pump's speed, not every actuation.
    for (const subject of ['olga', 'eve']) await authority.grant({ subject, capability: 'physical.actuate', tenantId: 'acme', attributes: { 'input.resource': 'pump-1', 'input.capability': 'setSpeed' } });
    await authority.grant({ subject: 'gateway-1', capability: 'physical.events.submit' });
  }
  const custody = new MemoryCustody();
  await custody.store({ reference: { secretId: 'plant-connection', tenantId: 'acme' }, value: secret, context: { tenantId: 'acme', principalId: 'host', purpose: 'seed', authorizationRef: 'seed' } });
  const log: string[] = [];
  const app = createServices({
    ...(options.db ? { db: options.db } : { memory: true, namespace: `physical-${crypto.randomUUID()}` }),
    application: 'plant-app', authorizer: authority, credentials: custody, servicePrincipal: { principalId: HOST },
    integrations: {
      log: { info: (m) => void log.push(m), warn: (m) => void log.push(m), error: (m) => void log.push(m) },
      providers: [{ definition: physical, tenantId: 'acme', config, credentials: { 'connection-1': REF } }],
    },
  });
  const call = <T = any>(claims: PrincipalClaims, capability: string, input: unknown = {}, idempotencyKey?: string) =>
    app.invoke(capability as never, { input, ...(idempotencyKey ? { idempotencyKey } : {}) } as never, { principal: app.identify(claims)! }) as Promise<T>;
  return { app, authority, custody, log, call, up: () => until('the pump', async () => (await call(viewer, 'physical.resources.state', { resource: 'pump-1' })).availability === 'connected') };
}
const speed = (rpm: number) => ({ resource: 'pump-1', capability: 'setSpeed', input: { rpm } });
const failed = (code: string, reason?: string) => (e: unknown) => isServiceAuthorityError(e) && e.code === code && (reason === undefined || e.details.reason === reason);

test('an MQTT device through Services: started from custody, discovered in the catalog, decided per resource, recorded', async () => {
  const pump = await MqttPump.connect(broker.port);
  const s = await scene(inAcme(mqttPlant(broker, { connection: { clientId: 'services-1', discovery: undefined } })), PROVIDER_CREDENTIAL);
  try {
    assert.deepEqual(await s.app.integrations!.health(), { physical: { state: 'not_started' } });
    await s.app.integrations!.startProviders();
    await s.up();
    const [entry] = await s.app.invoke('integrations.providers.read' as never, {} as never, { principal: s.app.identify(viewer)! }) as ProviderDescriptor[];
    assert.deepEqual([entry!.id, entry!.owners, entry!.credentials!.filter((c) => c.configured).map((c) => c.id)], ['physical', [], ['connection-1']]);
    assert.ok(entry!.capabilities.some((c) => c.name === 'physical.actuate' && c.effect === 'consequential'));

    const result = await s.call(operator, 'physical.actuate', speed(1200), 'job-1');
    assert.deepEqual([result.status, result.output], ['completed', { rpm: 1200 }]);
    assert.deepEqual(await s.call(operator, 'physical.actuate', speed(1200), 'job-1'), result);
    assert.equal(pump.commands.length, 1);

    // The question AuthBoundry was asked named the pump and the operation; the start was the host's, not the caller's.
    const asked = s.authority.requests.find((r) => r.capability === 'physical.actuate')!;
    assert.deepEqual([asked.resource.attributes!['input.resource'], asked.resource.attributes!['input.capability']], ['pump-1', 'setSpeed']);
    assert.deepEqual(s.custody.calls.filter((c) => c.op === 'withSecret').map((c) => c.context.principalId), [HOST]);

    await assert.rejects(s.call(viewer, 'physical.actuate', speed(5), 'v'), failed('DENIED'));
    await assert.rejects(s.call(operator, 'physical.actuate', { ...speed(5), resource: 'pump-2' }, 'other'), failed('DENIED'));
    await assert.rejects(s.call(agent, 'physical.actuate', speed(5), 'a'), failed('PROVIDER_ERROR', 'FORBIDDEN'));
    await assert.rejects(s.call(outsider, 'physical.resources.state', { resource: 'pump-1' }), failed('NOT_FOUND'));
    assert.deepEqual((await s.call(outsider, 'physical.resources.list')).items, []);
    assert.equal(pump.commands.length, 1);

    pump.behaviour = 'silent';
    await assert.rejects(s.call(operator, 'physical.actuate', speed(7), 'slow'), (e: unknown) => e instanceof IntegrationError && e.details.reason === 'effect_outcome_unknown');
    const calls = await s.app.invoke('integrations.calls.read' as never, {} as never, { principal: s.app.identify(operator)! }) as any[];
    assert.deepEqual(calls.map((c) => [c.capability, c.outcome, c.connectionId]).sort(), [['physical.actuate', 'succeeded', 'provider:physical'], ['physical.actuate', 'unknown', 'provider:physical']]);

    pump.behaviour = 'complete';
    await pump.alarm({ alarmId: 'a1', code: 'HOT' });
    const { events } = await s.call(operator, 'physical.events.read', { waitMs: 3000 });
    assert.deepEqual([events[0].type, events[0].tenant], ['alarm.raised', 'acme']);
    assert.ok(!JSON.stringify([s.log, entry, calls, events]).includes('pw-provider'), 'the credential is nowhere');
    assert.deepEqual(await s.app.integrations!.health(), { physical: { state: 'ready' } });
  } finally { await s.app.integrations!.close(); await pump.leave(); }
  await assert.rejects(s.call(viewer, 'physical.resources.list'), failed('PROVIDER_ERROR', 'provider_start_failed'));
});

test('the same calls over HTTP: only configuration differs, a repeat after a restart is not sent, and a gateway submits events', async () => {
  const s = await scene(inAcme(httpPlant(gateway.port)), gateway.authorization);
  try {
    await s.up();
    assert.equal((await s.call(operator, 'physical.actuate', speed(900), 'http-1')).status, 'completed');
    const submitting = s.call(gatewayId, 'physical.events.submit', { resource: 'pump-1', type: 'alarm.raised', data: { code: 'HOT' } }, 'e1');
    const page = await s.call(operator, 'physical.events.read', { waitMs: 3000 });
    await s.call(operator, 'physical.events.read', { cursor: page.cursor });
    assert.equal((await submitting).event, 'pump-1:alarm.raised:e1');
    await s.app.integrations!.close();
    const again = await scene(inAcme(httpPlant(gateway.port)), gateway.authorization, { db: s.app.db, authority: s.authority });
    try {
      await again.up();
      const sent = gateway.commands.length;
      assert.equal((await again.call(operator, 'physical.actuate', speed(900), 'http-1')).status, 'completed');
      assert.equal(gateway.commands.length, sent, 'the durable key answered it');
    } finally { await again.app.integrations!.close(); }
  } finally { await s.app.integrations!.close(); }
});

test('a start the host is not authorized for, or whose credential is missing, says so and can succeed later', async () => {
  const s = await scene(inAcme(httpPlant(gateway.port)), gateway.authorization);
  try {
    s.authority.clearGrants();
    await assert.rejects(s.app.integrations!.startProviders(), failed('DENIED'));
    await s.authority.grant({ subject: HOST, capability: 'integrations.providers.start' });
    await s.custody.remove({ reference: { secretId: 'plant-connection', tenantId: 'acme' }, context: { tenantId: 'acme', principalId: 'host', purpose: 'x', authorizationRef: 'x' } });
    await assert.rejects(s.app.integrations!.startProviders(), isServiceAuthorityError);
    await s.custody.store({ reference: { secretId: 'plant-connection', tenantId: 'acme' }, value: gateway.authorization, context: { tenantId: 'acme', principalId: 'host', purpose: 'seed', authorizationRef: 'seed' } });
    await s.app.integrations!.startProviders();
  } finally { await s.app.integrations!.close(); }
});

test('registration: what each kind of provider takes, and what it does not', () => {
  const config = httpPlant(1);
  const base = { definition: physical, tenantId: 'acme', config };
  assert.equal(registerProvider(base).id, 'physical');
  assert.throws(() => registerProvider({ definition: physical, config }), /tenantId is required/);
  assert.throws(() => registerProvider({ ...base, allowedHosts: ['x'] }), /allowedHosts is for providers that declare connections/);
  assert.throws(() => registerProvider({ ...base, credentials: { 'connection-1': 'raw-secret' as never } }), /credential-ref/);
  assert.throws(() => registerProvider({ ...base, credentials: { other: REF } }), /declares no credential/);
  assert.throws(() => registerProvider({ definition: testCalendarProvider({ base: 'https://x.example' }), allowedHosts: ['x.example'], tenantId: 'acme' }), /uses connections/);
  assert.throws(() => registerProvider({ definition: testCalendarProvider({ base: 'https://x.example' }) }), /allowedHosts is required/);
});
