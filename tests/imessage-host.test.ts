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

test('groups through Services: each capability its own grant, for one conversation at a time, and none of them comes with messaging', async (t) => {
  const support = await new FakeBridge().up();
  t.after(() => support.leave());
  const [trip, board] = ['group:GID-Trip', 'group:GID-Board'];
  for (const id of [trip, board]) support.knows(id, ['tel:+15550100', 'tel:+15550101', 'tel:+15550102']);
  const s = await scene({ support: support.socket });
  // Everything that writing messages needs, and all of its accounts and conversations.
  await s.authority.grant({ subject: 'writer', capability: 'imessage.messages.send' });
  await s.authority.grant({ subject: 'writer', capability: 'imessage.recipients.resolve' });
  // The planner may read, and change one group.
  for (const capability of ['imessage.conversations.list', 'imessage.conversations.get', 'imessage.conversations.participants']) await s.authority.grant({ subject: 'planner', capability });
  await s.authority.grant({ subject: 'planner', capability: 'imessage.groups.participants.add', attributes: { 'input.account': 'support', 'input.conversation': trip } });
  // The agent may write, but only there.
  await s.authority.grant({ subject: 'agent', capability: 'imessage.messages.send', attributes: { 'input.conversation': trip } });
  const [writer, planner, agent] = [who('writer'), who('planner'), who('agent')];
  const add = (claims: PrincipalClaims, conversation: string, key: string) => s.call(claims, 'imessage.groups.participants.add', { account: 'support', conversation, participants: ['+15550103'] }, key);
  const send = (claims: PrincipalClaims, input: object, key: string) => s.call(claims, 'imessage.messages.send', { account: 'support', text: 'x', ...input }, key);

  assert.equal((await send(writer, { conversation: board }, 'w')).status, 'accepted');
  for (const [capability, input, key] of [
    ['imessage.conversations.list', {}], ['imessage.conversations.get', { conversation: trip }], ['imessage.conversations.participants', { conversation: trip }], ['imessage.participants.get', { participant: '+15550100' }],
    ['imessage.groups.create', { participants: ['+15550100', '+15550101'], text: 'x' }, 'c'], ['imessage.groups.participants.add', { conversation: trip, participants: ['+15550103'] }, 'a'], ['imessage.groups.participants.remove', { conversation: trip, participants: ['+15550100'] }, 'r'],
  ] as Array<[string, object, string?]>) await assert.rejects(s.call(writer, capability, { account: 'support', ...input }, key), failed('DENIED'), capability);

  assert.equal((await s.call(planner, 'imessage.conversations.list', { account: 'support' })).items.length, 2);
  await assert.rejects(add(planner, board, 'b'), failed('DENIED'), 'the other group');
  const added = await add(planner, trip, 'a');
  assert.deepEqual([added.status, added.added], ['accepted', ['tel:+15550103']]);
  assert.deepEqual(await add(planner, trip, 'a'), added);
  await assert.rejects(add(planner, trip, 'again'), (e) => e instanceof IntegrationError && e.details.reason === 'imessage.ALREADY_IN_GROUP');
  await assert.rejects(s.call(planner, 'imessage.groups.participants.remove', { account: 'support', conversation: trip, participants: ['+15550100'] }, 'r'), failed('DENIED'), 'adding is not removing');
  await assert.rejects(s.call(who('planner', 'globex'), 'imessage.conversations.get', { account: 'support', conversation: trip }), (e) => (e as { code?: string }).code === 'NOT_FOUND' || failed('DENIED')(e), 'another tenant');

  // What the bridge says of it is not passed off as the reason, which is the provider's code.
  support.onSend = () => ({ ok: false, error: { code: 'not_connected', message: 'no connection' } });
  await assert.rejects(send(writer, { conversation: board }, 'n'), (e) => e instanceof IntegrationError && e.details.reason === 'imessage.UNAVAILABLE');
  support.onSend = () => ({ ok: true, value: {} });

  assert.equal((await send(agent, { conversation: trip }, 's')).conversation.id, trip);
  await assert.rejects(send(agent, { conversation: board }, 't'), failed('DENIED'));
  await assert.rejects(send(agent, { to: ['+15550100'] }, 'u'), failed('DENIED'), 'a call that names no conversation is not one for this one');
  assert.deepEqual([support.changes.map((c) => c.group), support.sends.map((m) => m.group)], [[trip], [board, trip]]);
  assert.doesNotMatch(JSON.stringify(s.log), /5550|GID/);
  await s.app.integrations!.close();
});

test('what is done to messages through Services: each its own grant, every refusal under the provider\'s own code with its details, and what others do as events', async (t) => {
  const support = await new FakeBridge().up();
  t.after(() => support.leave());
  const [ann, board, target] = ['mailto:ann@example.test', 'group:GID-Board', '11111111-1111-4111-8111-111111111111'];
  support.knows(ann, [ann]);
  support.knows(board, [ann, 'tel:+15550101']);
  const s = await scene({ support: support.socket });
  const HOW = { react: { reaction: 'like' }, reply: { text: 'the private text' }, edit: { text: 'the private text' }, unsend: {} } as const;
  type What = keyof typeof HOW;
  const kinds = Object.keys(HOW) as What[];
  let n = 0;
  const act = (claims: PrincipalClaims, what: What, conversation = ann, key = `k${(n += 1)}`) => s.call(claims, `imessage.messages.${what}`, { account: 'support', conversation, message: target, ...HOW[what] }, key);

  // Whoever may write and change groups may do none of it, and whoever may do one of them may not do another.
  await s.authority.grant({ subject: 'writer', capability: 'imessage.messages.send' });
  await s.authority.grant({ subject: 'writer', capability: 'imessage.groups.participants.add' });
  for (const what of kinds) await assert.rejects(act(who('writer'), what), failed('DENIED'), what);
  for (const what of kinds) await s.authority.grant({ subject: `only-${what}`, capability: `imessage.messages.${what}`, attributes: { 'input.conversation': ann } });
  for (const who1 of kinds) for (const what of kinds) {
    if (who1 !== what) await assert.rejects(act(who(`only-${who1}`), what), failed('DENIED'), `${who1} is not ${what}`);
  }
  await assert.rejects(act(who('only-edit'), 'edit', board), failed('DENIED'), 'another conversation');
  assert.deepEqual([support.acted.length, support.sends.length], [0, 0]);
  for (const what of kinds) {
    const done = await act(who(`only-${what}`), what, ann, 'one');
    assert.deepEqual([done.status, done.message], ['accepted', target]);
    assert.deepEqual(await act(who(`only-${what}`), what, ann, 'one'), done);
  }
  assert.deepEqual([support.acted.map((a) => a.do), support.sends.map((m) => m.replyTo)], [['react', 'edit', 'unsend'], [target]]);

  for (const [said, reason, what, more] of [
    ['unknown_message', 'UNKNOWN_MESSAGE', 'reply'], ['message_unsent', 'MESSAGE_UNSENT', 'react'], ['not_own_message', 'NOT_OWN_MESSAGE', 'edit'], ['unsupported_message', 'UNSUPPORTED_MESSAGE', 'unsend'],
    ['too_late', 'TOO_LATE', 'unsend'], ['edited_too_often', 'EDITED_TOO_OFTEN', 'edit'], ['busy', 'BUSY', 'edit'], ['not_a_member', 'NOT_A_MEMBER', 'react'], ['rejected', 'REJECTED', 'unsend', { status: 5000 }],
    ['unsupported_reaction', 'REACTION_NOT_SUPPORTED', 'react', { handles: [ann] }], ['not_reachable', 'NOT_REACHABLE', 'reply', { handles: [ann] }],
  ] as Array<[string, string, What, object?]>) {
    support.onAct = support.onSend = () => ({ ok: false, error: { code: said, message: 'why it is so', ...more } });
    const refused = await act(who(`only-${what}`), what).then(() => assert.fail(said), (e: IntegrationError) => e);
    assert.ok(refused instanceof IntegrationError);
    assert.equal(refused.details.reason, `imessage.${reason}`);
    const { recipients, status, why } = refused.failureDetails ?? {};
    assert.deepEqual([recipients, status, why], [more && 'handles' in more ? [ann] : undefined, more && 'status' in more ? 5000 : undefined, more ? undefined : 'why it is so'], reason);
  }
  support.onAct = () => 'vanish';
  await assert.rejects(act(who('only-unsend'), 'unsend', ann, 'lost'), (e) => e instanceof IntegrationError && e.details.reason === 'effect_outcome_unknown');
  const before = support.acted.length;
  support.acts = undefined;
  await support.up();
  await until('the account', async () => (await s.call(clerk, 'imessage.accounts.list')).items.find((a: any) => a.account === 'support').state === 'connected');
  await assert.rejects(act(who('only-unsend'), 'unsend', ann, 'lost'), IntegrationError);
  assert.equal(support.acted.length, before, 'nothing is done again to find out');
  // What runs the account now does none of it. That is said by its own code, and messages go on.
  for (const what of kinds) await assert.rejects(act(who(`only-${what}`), what), (e) => e instanceof IntegrationError && e.details.reason === 'imessage.NOT_OFFERED', what);
  support.onSend = () => ({ ok: true, value: {} });
  assert.equal((await s.call(who('writer'), 'imessage.messages.send', { account: 'support', conversation: ann, text: 'x' }, 'w')).status, 'accepted');

  support.arrives({ kind: 'reaction', guid: 'R1', reaction: 'love', emoji: null, added: true, part: null, sender: ann, message: target, conversation: support.conversations.get(ann) });
  support.acts = ['react', 'reply', 'edit', 'unsend'];
  await support.down();
  await support.up();
  const page = await until('it', async () => { const p = await s.call(reader, 'imessage.events.read', { waitMs: 500 }); return p.events.length > 0 && p; });
  assert.deepEqual([page.events[0].type, page.events[0].data.message, page.events[0].data.reaction, page.events[0].data.conversation.id], ['message.reaction', target, 'love', ann]);
  const calls = await s.app.invoke('integrations.calls.read' as never, {} as never, { principal: s.app.identify(clerk)! });
  assert.doesNotMatch(JSON.stringify([s.log, calls]), /private|ann@/);
  await s.app.integrations!.close();
});

test('delivery, read receipts and typing through Services: each its own grant, each person for themselves, and what passes in no record', async (t) => {
  const support = await new FakeBridge().up();
  t.after(() => support.leave());
  const [ann, ben, board, target] = ['mailto:ann@example.test', 'tel:+15550101', 'group:GID-Board', '11111111-1111-4111-8111-111111111111'];
  support.knows(board, [ann, ben]);
  const at = 1_760_000_000_000;
  support.receipts.set(target, { sent: { guid: target, to: [ann, ben], group: 'GID-Board', name: null, direct: false, state: 'accepted', status: 0, at }, sender: 'mailto:me@example.test', conversation: null, by: { [ann]: { delivered: { at, heard: at }, read: { at, heard: at } } } });
  const s = await scene({ support: support.socket });
  const calls: Record<string, [string, object, string?]> = {
    delivery: ['imessage.messages.delivery', { message: target }], receipts: ['imessage.messages.read.receipts', { message: target }], mark: ['imessage.messages.read.mark', { conversation: board, message: target }, 'm'],
    typing: ['imessage.presence.typing', {}], start: ['imessage.presence.typing.start', { conversation: board }, 's'], stop: ['imessage.presence.typing.stop', { conversation: board }, 'p'],
  };
  const call = (claims: PrincipalClaims, what: string, more: object = {}, key?: string) => s.call(claims, calls[what]![0], { account: 'support', ...calls[what]![1], ...more }, key ?? calls[what]![2]);
  // Whoever writes, and whoever takes the events, sees none of it and says none of it. Nor does one of them bring another.
  await s.authority.grant({ subject: 'writer', capability: 'imessage.messages.send' });
  for (const what of Object.keys(calls)) for (const subject of ['writer', 'reader']) await assert.rejects(call(who(subject), what), failed('DENIED'), what);
  for (const what of Object.keys(calls)) await s.authority.grant({ subject: `only-${what}`, capability: calls[what]![0], ...(calls[what]![2] ? { attributes: { 'input.conversation': board } } : {}) });
  for (const one of Object.keys(calls)) for (const what of Object.keys(calls)) if (one !== what) await assert.rejects(call(who(`only-${one}`), what), failed('DENIED'), `${one} is not ${what}`);
  await assert.rejects(call(who('only-mark'), 'mark', { conversation: ann }), failed('DENIED'), 'another conversation');
  assert.deepEqual(support.hints, []);

  assert.deepEqual((await call(who('only-delivery'), 'delivery')).participants.map((p: any) => [p.participant, p.state]), [[ann, 'delivered'], [ben, 'unknown']]);
  assert.deepEqual((await call(who('only-receipts'), 'receipts')).participants.map((p: any) => [p.participant, p.state]), [[ann, 'read'], [ben, 'unknown']]);
  assert.deepEqual([(await call(who('only-mark'), 'mark')).status, (await call(who('only-start'), 'start')).status, (await call(who('only-stop'), 'stop')).typing], ['dispatched', 'accepted', false]);
  assert.deepEqual(support.hints.map((h) => h['type']), ['read', 'typing', 'typing']);
  const { cursor } = await call(who('only-typing'), 'typing');
  support.types(ann);
  const page = await call(who('only-typing'), 'typing', { cursor, waitMs: 3000 });
  assert.deepEqual([page.observing, page.typing[0].participant, page.events.map((e: any) => e.type)], [true, ann, ['presence.typing.started']]);

  // Refused under the provider's own code; not known, and then not tried again, under AppPort's.
  for (const [said, reason] of [['own_message', 'OWN_MESSAGE'], ['message_unsent', 'MESSAGE_UNSENT'], ['not_reachable', 'NOT_REACHABLE']] as const) {
    support.onHint = () => ({ ok: false, error: { code: said, message: 'why it is so' } });
    await assert.rejects(call(who('only-mark'), 'mark', {}, said), (e) => e instanceof IntegrationError && e.details.reason === `imessage.${reason}`, said);
  }
  support.onHint = () => ({ ok: false, error: { code: 'superseded', message: 'meanwhile' } });
  await assert.rejects(call(who('only-start'), 'start', {}, 'late'), (e) => e instanceof IntegrationError && e.details.reason === 'imessage.SUPERSEDED');
  support.onHint = () => ({ ok: false, error: { code: 'unconfirmed', message: 'it broke' } });
  await assert.rejects(call(who('only-start'), 'start', {}, 'lost'), (e) => e instanceof IntegrationError && e.details.reason === 'effect_outcome_unknown');
  const hints = support.hints.length;
  await assert.rejects(call(who('only-start'), 'start', {}, 'lost'), (e) => e instanceof IntegrationError);
  assert.equal(support.hints.length, hints);
  await assert.rejects(call(who('only-delivery'), 'delivery', { message: 'other' }), (e) => e instanceof IntegrationError && e.details.reason === 'imessage.UNKNOWN_MESSAGE');
  // A host whose bridge offers none of it says so, and goes on.
  support.acts = ['react', 'reply', 'edit', 'unsend'];
  support.say();
  await until('it to be said', async () => (await s.call(clerk, 'imessage.accounts.list')).items[0].interactions.typing === 'unavailable');
  for (const what of Object.keys(calls)) await assert.rejects(call(who(`only-${what}`), what, {}, calls[what]![2] && 'old'), (e) => e instanceof IntegrationError && e.details.reason === 'imessage.NOT_OFFERED', what);
  assert.equal((await s.call(who('writer'), 'imessage.messages.send', { account: 'support', conversation: board, text: 'x' }, 'w')).status, 'accepted');

  const records = await s.app.invoke('integrations.calls.read' as never, {} as never, { principal: s.app.identify(clerk)! }) as any[];
  assert.doesNotMatch(JSON.stringify([records, s.log]), /5550|ann@|GID/);
  await s.app.integrations!.close();
});
