/**
 * @appport/imessage as a hosted provider of AppPort Services, with nothing added to Services for it: every call is
 * AuthBoundry's to decide, for one account at a time; what was sent is not sent again after a restart; and what arrives
 * is read by the one that may. The bridge is a stand-in, so this says nothing about iMessage itself.
 */
import assert from 'node:assert/strict';
import { test } from 'node:test';

import { createServices, IntegrationError, isServiceAuthorityError, type AppPortServices, type PrincipalClaims, type ProviderDescriptor } from '../src/index.js';
import { imessage } from '../providers/imessage/src/index.js';
import { FakeBridge } from '../providers/imessage/test/support/bridge.js';
import { until } from '../providers/imessage/test/support/host.js';
import { TestAuthority } from './support/authority.js';
import { MemoryCustody } from './support/custody.js';

const HOST = 'service:desk';
const who = (principalId: string, tenantId = 'acme'): PrincipalClaims => ({ principalId, principalType: 'host_session', tenantId });
const [clerk, reader, outsider] = [who('clerk'), who('reader'), who('clerk', 'globex')];
const failed = (code: string, reason?: string) => (e: unknown) => isServiceAuthorityError(e) && e.code === code && (reason === undefined || e.details.reason === reason);

async function scene(sockets: Record<string, string>, given: { db?: AppPortServices['db']; authority?: TestAuthority } = {}) {
  const authority = given.authority ?? new TestAuthority();
  if (!given.authority) {
    await authority.grant({ subject: HOST, capability: 'integrations.providers.start' });
    for (const subject of ['clerk', 'reader']) for (const capability of ['imessage.accounts.list', 'integrations.providers.read', 'integrations.calls.read']) await authority.grant({ subject, capability });
    // The clerk writes as `support`, not as `director`. Only the reader takes the events.
    await authority.grant({ subject: 'clerk', capability: 'imessage.messages.send', tenantId: 'acme', attributes: { 'input.account': 'support' } });
    await authority.grant({ subject: 'reader', capability: 'imessage.events.read' });
  }
  const log: string[] = [];
  const app = createServices({
    ...(given.db ? { db: given.db } : { memory: true, namespace: `imessage-${crypto.randomUUID()}` }),
    application: 'desk', authorizer: authority, credentials: new MemoryCustody(), servicePrincipal: { principalId: HOST },
    integrations: {
      log: { info: (m) => void log.push(m), warn: (m) => void log.push(m), error: (m) => void log.push(m) },
      providers: [{ definition: imessage, tenantId: 'acme', config: { accounts: Object.fromEntries(Object.entries(sockets).map(([name, socket]) => [name, { socket, tenant: 'acme' }])) } }],
    },
  });
  await app.integrations!.startProviders();
  const call = <T = any>(claims: PrincipalClaims, capability: string, input: unknown = {}, idempotencyKey?: string) =>
    app.invoke(capability as never, { input, ...(idempotencyKey ? { idempotencyKey } : {}) } as never, { principal: app.identify(claims)! }) as Promise<T>;
  await until('the accounts', async () => (await call(clerk, 'imessage.accounts.list')).items.every((a: any) => a.state === 'connected'));
  return { app, authority, log, call };
}

test('iMessage through Services: in the catalog, decided per account, recorded, sent once, received by whom may', async (t) => {
  const support = await new FakeBridge().up();
  const director = await new FakeBridge('mailto:director@example.test').up();
  t.after(() => Promise.all([support.leave(), director.leave()]));
  const s = await scene({ support: support.socket, director: director.socket });
  const message = (account: string) => ({ account, to: ['+15550100'], text: 'the private text' });

  const [entry] = await s.app.invoke('integrations.providers.read' as never, {} as never, { principal: s.app.identify(clerk)! }) as ProviderDescriptor[];
  assert.deepEqual([entry!.id, entry!.owners], ['imessage', []]);
  assert.ok(entry!.capabilities.some((c) => c.name === 'imessage.messages.send' && c.effect === 'consequential'));

  const sent = await s.call(clerk, 'imessage.messages.send', message('support'), 'order-1');
  assert.deepEqual([sent.status, sent.id], ['accepted', support.sends[0]!.guid]);
  assert.deepEqual(await s.call(clerk, 'imessage.messages.send', message('support'), 'order-1'), sent);

  await assert.rejects(s.call(clerk, 'imessage.messages.send', message('director'), 'd'), failed('DENIED'), 'another account');
  await assert.rejects(s.call(reader, 'imessage.messages.send', message('support'), 'r'), failed('DENIED'), 'another person');
  await assert.rejects(s.call(outsider, 'imessage.messages.send', message('support'), 'o'), failed('DENIED'), 'another tenant');
  await assert.rejects(s.call(clerk, 'imessage.events.read'), failed('DENIED'), 'sending is not reading');
  assert.deepEqual([support.sends.length, director.sends.length], [1, 0]);
  assert.deepEqual((await s.call(outsider, 'imessage.accounts.list')).items, []);

  support.onSend = () => ({ ok: false, error: { code: 'unconfirmed', message: 'no answer' } });
  await assert.rejects(s.call(clerk, 'imessage.messages.send', message('support'), 'order-2'), (e) => e instanceof IntegrationError && e.details.reason === 'effect_outcome_unknown');
  support.onSend = () => ({ ok: false, error: { code: 'not_reachable', message: 'no', handles: ['tel:+15550100'] } });
  await assert.rejects(s.call(clerk, 'imessage.messages.send', message('support'), 'order-3'), (e) => e instanceof IntegrationError && e.details.reason === 'imessage.NOT_REACHABLE');
  const calls = await s.app.invoke('integrations.calls.read' as never, {} as never, { principal: s.app.identify(clerk)! }) as any[];
  assert.deepEqual(calls.map((c) => [c.capability, c.outcome]).sort(), [['imessage.messages.send', 'failed'], ['imessage.messages.send', 'succeeded'], ['imessage.messages.send', 'unknown']]);

  support.message('M1', 'the private answer');
  const page = await s.call(reader, 'imessage.events.read', { waitMs: 3000 });
  assert.deepEqual([page.events[0].type, page.events[0].account, page.events[0].data.text], ['message.received', 'support', 'the private answer']);
  assert.equal(support.inbox.size, 1);

  // Restarted before it said that it had kept the message: it comes again, under the same id, and nothing is sent again.
  await s.app.integrations!.close();
  const again = await scene({ support: support.socket, director: director.socket }, { db: s.app.db, authority: s.authority });
  const repeated = await until('it again', async () => { const p = await again.call(reader, 'imessage.events.read'); return p.events.length > 0 && p; });
  assert.deepEqual(repeated.events, page.events);
  assert.deepEqual((await again.call(reader, 'imessage.events.read', { cursor: repeated.cursor })).events, []);
  await until('its release', () => support.inbox.size === 0);
  assert.deepEqual(await again.call(clerk, 'imessage.messages.send', message('support'), 'order-1'), sent);
  assert.equal(support.sends.length, 2, 'the durable key answered it');
  assert.doesNotMatch(JSON.stringify([s.log, again.log, calls, entry]), /private|5550100/, 'what is said, and to whom, is in no log and no record');
  await again.app.integrations!.close();
});
