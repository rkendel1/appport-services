/**
 * The attachments of @appport/imessage kept as AppPort Services' files, through `providerFiles`: no other storage, no
 * other authority. What is sent is read as whoever sends it, what arrives is kept as the application, AuthBoundry
 * decides both, and an interrupted transfer leaves one file. The bridge is a stand-in: nothing here is about iMessage.
 */
import assert from 'node:assert/strict';
import { randomBytes } from 'node:crypto';
import { test, type TestContext } from 'node:test';

import { createServices, isServiceAuthorityError, providerFiles, type AppPortServices, type PrincipalClaims } from '../src/index.js';
import { imessageProvider } from '../providers/imessage/src/index.js';
import { FakeBridge } from '../providers/imessage/test/support/bridge.js';
import { until } from '../providers/imessage/test/support/host.js';
import { TestAuthority } from './support/authority.js';
import { MemoryCustody } from './support/custody.js';

const HOST = 'service:desk';
const who = (principalId: string, tenantId = 'acme', more: Partial<PrincipalClaims> = {}): PrincipalClaims => ({ principalId, principalType: 'host_session', tenantId, ...more });
const [clerk, colleague, reader, outsider] = [who('clerk'), who('colleague'), who('reader'), who('reader', 'globex')];
const denied = (e: unknown) => isServiceAuthorityError(e) && e.code === 'DENIED';
const png = (size: number) => { const bytes = randomBytes(size); bytes.set(Buffer.from('89504e470d0a1a0a', 'hex')); return bytes; };

async function grants(authority: TestAuthority) {
  await authority.grant({ subject: HOST, capability: 'integrations.providers.start' });
  for (const capability of ['files.write', 'files.read']) await authority.grant({ subject: HOST, capability, tenantId: 'acme', attributes: { owner: 'imessage:support' } });
  await authority.grant({ subject: 'clerk', capability: 'imessage.messages.send', attributes: { 'input.account': 'support' } });
  for (const subject of ['clerk', 'colleague']) for (const capability of ['files.write', 'files.read']) await authority.grant({ subject, capability, attributes: { owner: subject } });
  for (const capability of ['imessage.accounts.list', 'imessage.events.read', 'imessage.attachments.get', 'imessage.attachments.download']) await authority.grant({ subject: 'reader', capability });
  await authority.grant({ subject: 'reader', capability: 'files.read', attributes: { owner: 'imessage:support' } });
}

async function desk(t: TestContext, socket: string, given: { db?: AppPortServices['db']; authority?: TestAuthority; keepDays?: number; quota?: number; retryMs?: number[] } = {}) {
  const authority = given.authority ?? new TestAuthority();
  if (!given.authority) await grants(authority);
  const app: AppPortServices = createServices({
    ...(given.db ? { db: given.db } : { memory: true, namespace: `attachments-${crypto.randomUUID()}` }),
    application: 'desk', authorizer: authority, credentials: new MemoryCustody(), servicePrincipal: { principalId: HOST },
    ...(given.quota ? { files: { quota: { maxBytes: given.quota } } } : {}),
    integrations: {
      log: { info: () => undefined, warn: () => undefined, error: () => undefined },
      providers: [{ definition: imessageProvider({ storage: providerFiles(() => app, { url: (id) => `https://desk.example.test/files/${id}`, ...(given.keepDays === undefined ? {} : { keepDays: given.keepDays }) }), retryMs: given.retryMs ?? [10] }), tenantId: 'acme', config: { accounts: { support: { socket, tenant: 'acme' } } } }],
    },
  });
  await app.integrations!.startProviders();
  t.after(() => app.integrations!.close());
  const as = (claims: PrincipalClaims) => app.identify(claims)!;
  const call = <T = any>(claims: PrincipalClaims, capability: string, input: unknown = {}, idempotencyKey?: string) => app.invoke(capability as never, { input, ...(idempotencyKey ? { idempotencyKey } : {}) } as never, { principal: as(claims) }) as Promise<T>;
  await until('the account', async () => (await call(reader, 'imessage.accounts.list')).items[0]?.state === 'connected');
  const events = (n: number) => until(`${n} events`, async () => { const page = await call(reader, 'imessage.events.read', { waitMs: 200 }); return page.events.length >= n && page.events; });
  const send = (claims: PrincipalClaims, file: unknown, key: string = crypto.randomUUID()) => call(claims, 'imessage.messages.send', { account: 'support', to: ['+15550100'], attachments: [{ file }] }, key);
  return { app, authority, as, call, events, send };
}
const reference = (file: { id: string; size: number; contentType?: string; checksum?: string }) => ({ type: 'blob', id: file.id, size: file.size, contentType: file.contentType, ...(file.checksum ? { digest: file.checksum } : {}) });

test('sends a file only as someone who may read it', async (t) => {
  const bridge = await new FakeBridge().up();
  t.after(() => bridge.leave());
  const s = await desk(t, bridge.socket);
  const bytes = png(3000);
  const upload = (claims: PrincipalClaims) => s.app.files.upload({ name: 'plan.png', contentType: 'image/png', data: bytes }, s.as(claims));
  const [mine, theirs] = [await upload(clerk), await upload(colleague)];
  assert.equal((await s.send(clerk, reference(mine))).status, 'accepted');
  assert.ok(bridge.sends[0]!.attachments![0]!.content.equals(bytes));
  const refused = (e: any) => e.code === 'NOT_FOUND' && /no file that the caller may read/.test(e.message);
  await assert.rejects(s.send(clerk, reference(theirs)), refused, "a colleague's file");
  await assert.rejects(s.send(colleague, reference(theirs)), denied, 'who may not send, whatever they may read');
  // An agent of the clerk whose delegation covers sending, and not files.
  await s.authority.grant({ subject: 'agent-7', capability: 'imessage.messages.send', delegationId: 'd-1' });
  await assert.rejects(s.send(who('agent-7', 'acme', { principalType: 'agent', delegationId: 'd-1' } as Partial<PrincipalClaims>), reference(mine)), refused);
  await assert.rejects(s.send(clerk, { ...reference(mine), size: 1 }), (e: any) => e.code === 'INVALID_REQUEST' && e.details.reason === 'changed' && /Attachment 1 is not the file/.test(e.message));
  assert.equal(bridge.sends.length, 1);
  assert.ok(s.authority.requests.some((r) => r.capability === 'files.read' && r.subject.id === 'agent-7' && r.context.delegation_id === 'd-1'), 'asked as the agent, with its delegation');
});

test('keeps what arrives as the application, for whom policy says, and deletes it when told to', async (t) => {
  const bridge = await new FakeBridge().up();
  t.after(() => bridge.leave());
  const s = await desk(t, bridge.socket, { keepDays: 1.5 / 86_400 });
  const contents = [png(9 * 1024 * 1024), Buffer.alloc(0)];
  bridge.messageWith('M1', 'plans', [{ name: 'plan.png', mimeType: 'image/png', content: contents[0]! }, { name: 'empty.txt', mimeType: 'text/plain', content: contents[1]! }]);
  const events = (await s.events(3)).slice(1);
  for (const { type, data, tenant } of events) {
    assert.deepEqual([type, tenant, data.file.url], ['attachment.received', 'acme', `https://desk.example.test/files/${data.file.id}`]);
    const { file, bytes } = await s.app.files.download('acme', data.file.id, s.as(reader));
    assert.ok(contents[data.name === 'plan.png' ? 0 : 1]!.equals(bytes));
    assert.deepEqual([file.owner, file.name, file.contentType, `sha256:${(file.metadata as any).sha256}`], ['imessage:support', data.name, data.file.contentType, data.file.digest]);
    for (const claims of [clerk, outsider]) await assert.rejects(s.app.files.download('acme', data.file.id, s.as(claims)), denied);
    await assert.rejects(s.app.files.download('globex', data.file.id, s.as(outsider)), /not found/i);
  }
  assert.deepEqual((await s.call(outsider, 'imessage.accounts.list')).items, []);
  await assert.rejects(s.call(outsider, 'imessage.attachments.get', { account: 'support', id: events[0].data.id }));
  await assert.rejects(s.call(clerk, 'imessage.attachments.get', { account: 'support', id: events[0].data.id }), denied);

  await s.authority.grant({ subject: 'janitor', capability: 'files.delete' });
  await until('the end of their time', async () => {
    await s.app.files.sweep('acme', s.as(who('janitor')));
    return (await s.app.files.list('acme', s.as(reader), { owner: 'imessage:support' })).length === 0;
  });
  await assert.rejects(s.app.files.download('acme', events[0].data.file.id, s.as(reader)), /not found/i);
});

test('a storage that refuses costs neither the message nor the attachment', async (t) => {
  const bridge = await new FakeBridge().up();
  t.after(() => bridge.leave());
  const authority = new TestAuthority();
  await authority.grant({ subject: HOST, capability: 'integrations.providers.start' });
  for (const capability of ['imessage.accounts.list', 'imessage.events.read', 'imessage.attachments.download']) await authority.grant({ subject: 'reader', capability });
  const s = await desk(t, bridge.socket, { authority });
  const [id] = bridge.messageWith('M1', 'plans', [{ name: 'plan.png', mimeType: 'image/png', content: png(5000) }]);
  const [message, failed] = await s.events(2);
  assert.deepEqual([message.data.text, failed.type, failed.data.failure], ['plans', 'attachment.failed', { reason: 'storage_failed', retryable: true }]);
  await grants(authority);
  assert.equal((await s.call(reader, 'imessage.attachments.download', { account: 'support', id, waitMs: 5000 })).status, 'stored');

  await s.app.integrations!.close();
  const full = await desk(t, bridge.socket, { quota: 4000 });
  bridge.messageWith('M2', 'more', [{ name: 'plan.png', mimeType: 'image/png', content: png(5000) }]);
  const later = await until('the failure', async () => (await full.events(1)).find((e: any) => e.type === 'attachment.failed' && e.data.message === 'M2'));
  assert.deepEqual(later.data.failure, { reason: 'storage_failed', retryable: true });
});

test('goes on after a restart with the parts that are missing, and leaves one file', async (t) => {
  const bridge = await new FakeBridge().up();
  t.after(() => bridge.leave());
  const one = await desk(t, bridge.socket, { retryMs: [60_000] });
  // Three parts of 8 MiB at the most. The policy fails before the third.
  const content = png(17 * 1024 * 1024);
  const { authorize } = one.authority;
  const parts: string[] = [];
  let away = true;
  one.authority.authorize = function (request, options) {
    if (request.resource.attributes?.operation === 'upload-part') {
      if (away && request.resource.attributes.partNumber === '3') throw new Error('away');
      parts.push(request.resource.attributes.partNumber!);
    }
    return authorize.call(this, request, options);
  };
  const [id] = bridge.messageWith('M1', '', [{ name: 'plan.png', mimeType: 'image/png', content }]);
  await until('two parts', () => parts.length === 2);
  await one.app.integrations!.close();
  away = false;
  const two = await desk(t, bridge.socket, { db: one.app.db, authority: one.authority });
  const received = (await two.events(2)).find((e: any) => e.type === 'attachment.received');
  assert.deepEqual(parts, ['1', '2', '3']);
  assert.ok(content.equals((await two.app.files.download('acme', received.data.file.id, two.as(reader))).bytes));
  assert.deepEqual((await two.app.files.list('acme', two.as(reader), { owner: 'imessage:support' })).map((f) => f.id), [received.data.file.id]);
  assert.equal((await two.call(reader, 'imessage.attachments.get', { account: 'support', id })).file.id, received.data.file.id);
});
