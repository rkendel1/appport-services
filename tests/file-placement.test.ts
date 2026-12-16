import assert from 'node:assert/strict';
import { createHash } from 'node:crypto';
import test from 'node:test';

import {
  ConfiguredPlacementResolver, createObjectStore, createServices, isServiceAuthorityError, S3ObjectStore, STORAGE_PLACEMENT_PRECEDENCE,
  type AppPortServices, type StoragePlacementConfig,
} from '../src/index.js';
import { TestAuthority } from './support/authority.js';
import { MemoryCustody } from './support/custody.js';
import { mockS3, type MockS3 } from './support/mock-s3.js';

const CREDENTIALS = { accessKeyId: 'AKIDTEST', secretAccessKey: 'test-secret-key' };
const sha256 = (value: string | Buffer) => `sha256:${createHash('sha256').update(value).digest('hex')}`;

test('placement: precedence is override > category > environment > application > organization > default, and deterministic', () => {
  assert.deepEqual(STORAGE_PLACEMENT_PRECEDENCE, ['override', 'category', 'environment', 'application', 'organization', 'default']);
  const resolver = new ConfiguredPlacementResolver({
    default: 'platform', organizations: { 'tenant-a': 'org-a' }, applications: { meetings: 'app-m' }, environments: { staging: 'env-s' }, categories: { avatars: 'cat-av' }, overridable: ['vault'],
  });
  assert.deepEqual(new Set(resolver.stores), new Set(['platform', 'org-a', 'app-m', 'env-s', 'cat-av', 'vault']));
  const base = { tenantId: 'tenant-z', applicationId: 'other' };
  assert.deepEqual(resolver.resolve(base), { store: 'platform', rule: 'default' });
  assert.deepEqual(resolver.resolve({ ...base, tenantId: 'tenant-a' }), { store: 'org-a', rule: 'organization', key: 'tenant-a' });
  assert.deepEqual(resolver.resolve({ tenantId: 'tenant-a', applicationId: 'meetings' }), { store: 'app-m', rule: 'application', key: 'meetings' });
  assert.deepEqual(resolver.resolve({ tenantId: 'tenant-a', applicationId: 'meetings', environment: 'staging' }), { store: 'env-s', rule: 'environment', key: 'staging' });
  assert.deepEqual(resolver.resolve({ tenantId: 'tenant-a', applicationId: 'meetings', environment: 'staging', category: 'avatars' }), { store: 'cat-av', rule: 'category', key: 'avatars' });
  assert.deepEqual(resolver.resolve({ tenantId: 'tenant-a', applicationId: 'meetings', environment: 'staging', category: 'avatars', override: 'vault' }), { store: 'vault', rule: 'override', key: 'vault' });
  // Unknown entries inherit from the next level; a store that is not overridable cannot be requested.
  assert.deepEqual(resolver.resolve({ ...base, category: 'unlisted', environment: 'prod' }), { store: 'platform', rule: 'default' });
  assert.throws(() => resolver.resolve({ ...base, override: 'org-a' }), /cannot be requested explicitly/);
  assert.throws(() => resolver.resolve({ ...base, category: 'toString' as never, override: '__proto__' }), /cannot be requested/);
  assert.deepEqual(resolver.resolve({ ...base, category: 'constructor' }), { store: 'platform', rule: 'default' }, 'prototype keys never match a level');
  assert.throws(() => new ConfiguredPlacementResolver({ default: '' } as StoragePlacementConfig), /default/);
});

test('createObjectStore: a destination described as data; unknown providers and inline secrets are refused', () => {
  const store = createObjectStore({ provider: 's3', id: 'eu', bucket: 'files-eu', region: 'eu-west-1', accessKeyId: 'AKID', credentialRef: 'credential-ref:eu' });
  assert.equal(store.id, 'eu');
  assert.equal(store.provider, 's3');
  assert.equal(typeof store.presignPut, 'function');
  assert.throws(() => createObjectStore({ provider: 'gcs', id: 'x' } as never), /Unknown object store provider "gcs"/);
  assert.throws(() => createObjectStore({ provider: 's3', id: 'eu', bucket: 'files-eu', region: 'eu-west-1', accessKeyId: 'AKID', credentialRef: 'the-secret-itself' }), /credentialRef must be a credential-ref/);
});

interface Env {
  services: AppPortServices;
  hostA: ReturnType<AppPortServices['identify']> & object;
  hostB: ReturnType<AppPortServices['identify']> & object;
  authority: TestAuthority;
  db: AppPortServices['db'];
  primary: MockS3;
  archive: MockS3;
  reopen(placement: StoragePlacementConfig): AppPortServices;
}

async function environment(placement: StoragePlacementConfig, authority = new TestAuthority({ allowAll: true })): Promise<Env & { close(): Promise<void> }> {
  const primary = await mockS3({ bucket: 'primary', region: 'auto', credentials: CREDENTIALS });
  const archive = await mockS3({ bucket: 'archive', region: 'auto', credentials: CREDENTIALS });
  const custody = new MemoryCustody();
  for (const tenantId of ['tenant-a', 'tenant-b']) {
    for (const secretId of ['primary', 'archive']) {
      await custody.store({ reference: { secretId, tenantId }, value: CREDENTIALS.secretAccessKey, context: { tenantId, principalId: 'host', purpose: 'test', authorizationRef: 'setup' } });
    }
  }
  const base = createServices({ memory: true, namespace: `placement-${crypto.randomUUID()}`, application: 'meetings', authorizer: authority } as never);
  const db = base.db;
  const stores = () => [
    new S3ObjectStore({ id: 'primary', bucket: 'primary', region: 'auto', endpoint: primary.endpoint, accessKeyId: CREDENTIALS.accessKeyId, credentialRef: 'credential-ref:primary', minPartSize: 1 }),
    new S3ObjectStore({ id: 'archive', bucket: 'archive', region: 'auto', endpoint: archive.endpoint, accessKeyId: CREDENTIALS.accessKeyId, credentialRef: 'credential-ref:archive', minPartSize: 1 }),
  ];
  const reopen = (config: StoragePlacementConfig) => createServices({
    db, application: 'meetings', authorizer: authority, credentials: custody, outboundDestinationPolicy: { allowPrivateNetworks: true },
    files: { objectStore: false, objectStores: stores(), placement: config, environment: 'production' },
  } as never) as AppPortServices;
  const services = reopen(placement);
  const hostA = services.identify({ principalId: 'host-1', principalType: 'user', tenantId: 'tenant-a' })!;
  const hostB = services.identify({ principalId: 'host-2', principalType: 'user', tenantId: 'tenant-b' })!;
  return { services, hostA, hostB, authority, db, primary, archive, reopen, close: async () => { await primary.close(); await archive.close(); } };
}

async function directUpload(env: Env, services: AppPortServices, principal: Env['hostA'], body: string, input: Record<string, unknown> = {}) {
  const { file, upload } = await services.files.createUploadUrl({ name: 'report.txt', contentType: 'text/plain', size: Buffer.byteLength(body), ...input } as never, principal);
  const put = await fetch(upload.url, { method: 'PUT', body, headers: upload.headers });
  assert.equal(put.status, 200);
  return { file, upload };
}

test('placement: the decision is persisted with the file; a configuration change places new files elsewhere and never moves existing ones', async () => {
  const env = await environment({ default: 'primary', categories: { exports: 'archive' } });
  try {
    const { file } = await directUpload(env, env.services, env.hostA, 'quarterly numbers');
    assert.equal(file.objectStore, 'primary');
    assert.deepEqual(file.placement, { store: 'primary', rule: 'default' });
    assert.equal(file.provider, 's3');
    const ready = await env.services.files.confirmUpload('tenant-a', file.id, env.hostA);
    assert.equal(ready.status, 'ready');
    // Category placement for a new file.
    const exported = await env.services.files.upload({ name: 'export.csv', category: 'exports', data: Buffer.from('a,b') } as never, env.hostA);
    assert.equal(exported.objectStore, 'archive');
    assert.deepEqual(exported.placement, { store: 'archive', rule: 'category', key: 'exports' });
    assert.equal(exported.category, 'exports');
    assert.ok(env.archive.objects.has(`meetings/tenant-a/${exported.id}`));
    // The operator changes the configuration: everything now defaults to the archive.
    const changed = env.reopen({ default: 'archive' });
    const later = await changed.files.upload({ name: 'later.txt', data: Buffer.from('later') } as never, env.hostA);
    assert.equal(later.objectStore, 'archive');
    // The earlier file keeps its id, record and destination; download and delete use the original store.
    const again = await changed.files.get('tenant-a', file.id, env.hostA);
    assert.equal(again.id, file.id);
    assert.equal(again.objectStore, 'primary');
    const link = await changed.files.createDownloadUrl('tenant-a', file.id, env.hostA, { expiresInSeconds: 60 });
    assert.ok(link.url.startsWith(`${env.primary.endpoint}/primary/`), 'download uses the original placement');
    assert.equal(await (await fetch(link.url)).text(), 'quarterly numbers');
    await changed.files.delete('tenant-a', file.id, env.hostA);
    assert.equal(env.primary.objects.has(`meetings/tenant-a/${file.id}`), false, 'delete removed the bytes from the original store');
  } finally {
    await env.close();
  }
});

test('placement: an explicit override needs an overridable store and is visible to AuthBoundry, which can refuse it', async () => {
  const authority = new TestAuthority();
  const env = await environment({ default: 'primary', overridable: ['archive'] }, authority);
  try {
    await authority.grant({ subject: 'host-1', capability: 'files.write', attributes: { placementRule: 'default' } });
    await authority.grant({ subject: 'host-1', capability: 'files.read' });
    const plain = await env.services.files.upload({ name: 'a.txt', data: Buffer.from('a') } as never, env.hostA);
    assert.equal(plain.objectStore, 'primary');
    await assert.rejects(env.services.files.upload({ name: 'b.txt', placement: 'archive', data: Buffer.from('b') } as never, env.hostA), (error: unknown) => isServiceAuthorityError(error) && error.code === 'DENIED');
    assert.equal(env.archive.objects.size, 0, 'a refused override stores nothing');
    await assert.rejects(env.services.files.upload({ name: 'c.txt', placement: 'nowhere', data: Buffer.from('c') } as never, env.hostA), /cannot be requested explicitly/);
    await authority.grant({ subject: 'host-1', capability: 'files.write', attributes: { placementOverride: 'archive' } });
    const overridden = await env.services.files.upload({ name: 'b.txt', placement: 'archive', data: Buffer.from('b') } as never, env.hostA);
    assert.deepEqual(overridden.placement, { store: 'archive', rule: 'override', key: 'archive' });
    const request = authority.requests.at(-1)!;
    assert.equal(request.resource.attributes?.placementOverride, 'archive');
  } finally {
    await env.close();
  }
});

test('direct upload: the target carries no credential; completion verifies the stored object, is idempotent, and rejects mismatches', async () => {
  const env = await environment({ default: 'primary' });
  try {
    const body = 'hello direct world';
    const { file, upload } = await directUpload(env, env.services, env.hostA, body, { checksum: sha256(body) });
    const serialized = JSON.stringify(upload);
    assert.doesNotMatch(serialized, /test-secret-key/);
    assert.doesNotMatch(serialized, /credential-ref/);
    assert.doesNotMatch(upload.url, /X-Amz-Security-Token/);
    assert.match(upload.url, /X-Amz-SignedHeaders=content-length%3Bcontent-type%3Bhost%3Bif-none-match/);
    assert.equal(upload.size, Buffer.byteLength(body));
    const expires = Number(new URL(upload.url).searchParams.get('X-Amz-Expires'));
    assert.ok(expires > 0 && expires <= 900, 'short-lived');
    const key = new URL(upload.url).pathname.split('/').at(-1)!;
    assert.match(key, /^[0-9a-f-]{36}$/, 'unpredictable key (random UUID)');
    const confirmed = await env.services.files.confirmUpload('tenant-a', file.id, env.hostA);
    assert.equal(confirmed.status, 'ready');
    assert.equal(confirmed.checksum, sha256(body), 'checksum recorded from the stored bytes');
    const again = await env.services.files.confirmUpload('tenant-a', file.id, env.hostA);
    assert.deepEqual(again, confirmed, 'idempotent completion');

    // Declared checksum differs from what was stored: discarded, nothing served.
    const wrong = await directUpload(env, env.services, env.hostA, 'tampered bytes', { checksum: sha256('other bytes!!!') });
    await assert.rejects(env.services.files.confirmUpload('tenant-a', wrong.file.id, env.hostA), /checksum; the upload was discarded/);
    await assert.rejects(env.services.files.get('tenant-a', wrong.file.id, env.hostA), /not found/i);
    assert.equal(env.primary.objects.has(`meetings/tenant-a/${wrong.file.id}`), false);

    // Nothing uploaded yet: refused without discarding (the client may still be sending).
    const pending = await env.services.files.createUploadUrl({ name: 'later.txt', size: 5 } as never, env.hostA);
    await assert.rejects(env.services.files.confirmUpload('tenant-a', pending.file.id, env.hostA), /Nothing was uploaded/);

    // Client reports completion for a file whose stored size differs (an S3 store that does not
    // enforce signed lengths): the service checks the object itself.
    const short = await env.services.files.createUploadUrl({ name: 'short.txt', size: 10 } as never, env.hostA);
    env.primary.objects.set(`meetings/tenant-a/${short.file.id}`, Buffer.from('abc'));
    await assert.rejects(env.services.files.confirmUpload('tenant-a', short.file.id, env.hostA), /Uploaded 3 bytes, declared 10/);

    // Invalid intents are refused up front.
    await assert.rejects(env.services.files.createUploadUrl({ name: 'x', size: 3, checksum: 'md5:abc' } as never, env.hostA), /checksum must be sha256/);
    await assert.rejects(env.services.files.createUploadUrl({ name: 'x', size: 3, category: '../etc' } as never, env.hostA), /category must be/);
  } finally {
    await env.close();
  }
});

test('direct upload: an expired intent is rejected and discarded; another tenant cannot confirm, read or delete', async () => {
  const env = await environment({ default: 'primary' });
  try {
    const body = 'tenant a secret';
    const { file } = await directUpload(env, env.services, env.hostA, body);
    await assert.rejects(env.services.files.confirmUpload('tenant-b', file.id, env.hostB), /not found|tenant/i);
    await assert.rejects(env.services.files.confirmUpload('tenant-a', file.id, env.hostB), (error: unknown) => isServiceAuthorityError(error) || /tenant|not found/i.test(String(error)));
    const confirmed = await env.services.files.confirmUpload('tenant-a', file.id, env.hostA);
    await assert.rejects(env.services.files.createDownloadUrl('tenant-b', file.id, env.hostB), /not found/i);
    await env.services.files.delete('tenant-b', file.id, env.hostB);
    assert.ok(env.primary.objects.has(`meetings/tenant-a/${confirmed.id}`), 'another tenant cannot delete');

    // Expire an intent (its durable session record), then confirm: rejected and discarded.
    const late = await directUpload(env, env.services, env.hostA, 'too late');
    const uploads = env.db.collection<{ id: string; expiresAt: string; __version: number }>('file_uploads');
    const session = await uploads.get(late.file.uploadId!);
    assert.ok(session);
    await uploads.updateIfVersion(session.id, session.__version, { ...session, expiresAt: new Date(Date.now() - 1000).toISOString() } as never);
    await assert.rejects(env.services.files.confirmUpload('tenant-a', late.file.id, env.hostA), /expired; the upload was discarded/);
    assert.equal(env.primary.objects.has(`meetings/tenant-a/${late.file.id}`), false);
  } finally {
    await env.close();
  }
});

test('lifecycle: abandoned direct uploads are cleaned once their URL expires; a failed byte release is retried by delete and sweep', async () => {
  const env = await environment({ default: 'primary' });
  try {
    const uploads = env.db.collection<{ id: string; status: string; expiresAt: string; __version: number }>('file_uploads');
    // Abort while the URL is still live, then the client writes anyway.
    const { file, upload } = await env.services.files.createUploadUrl({ name: 'abandoned.txt', contentType: 'text/plain', size: 4 } as never, env.hostA);
    await env.services.files.abortUpload('tenant-a', file.uploadId!, env.hostA);
    assert.equal((await uploads.get(file.uploadId!))?.status, 'aborting');
    assert.equal((await fetch(upload.url, { method: 'PUT', body: 'late', headers: upload.headers })).status, 200);
    assert.ok(env.primary.objects.has(`meetings/tenant-a/${file.id}`), 'the orphan exists');
    const before = await env.services.files.sweep('tenant-a', env.hostA);
    assert.equal(before.releasedBytes, undefined, 'not before the URL expires');
    const session = (await uploads.get(file.uploadId!))!;
    await uploads.updateIfVersion(session.id, session.__version, { ...session, expiresAt: new Date(Date.now() - 1000).toISOString() } as never);
    const after = await env.services.files.sweep('tenant-a', env.hostA);
    assert.deepEqual(after.releasedBytes, [file.id]);
    assert.equal(env.primary.objects.has(`meetings/tenant-a/${file.id}`), false, 'orphan removed');
    assert.equal((await uploads.get(file.uploadId!))?.status, 'aborted');

    // Delete whose byte release fails: the record is durably soft-deleted and still holds bytes.
    const kept = await env.services.files.upload({ name: 'kept.txt', data: Buffer.from('kept') } as never, env.hostA);
    const key = `meetings/tenant-a/${kept.id}`;
    await env.primary.close();
    await assert.rejects(env.services.files.delete('tenant-a', kept.id, env.hostA));
    const record = await env.db.collection<{ id: string; deletedAt?: string; bytesReleasedAt?: string }>('files').get(kept.id);
    assert.ok(record?.deletedAt, 'soft delete is durable');
    assert.equal(record?.bytesReleasedAt, undefined, 'bytes still held');
    await assert.rejects(env.services.files.get('tenant-a', kept.id, env.hostA), /not found/i, 'not served once deleted');
    // The store comes back (same port): delete again (the outbox retry) releases the bytes.
    const port = Number(new URL(env.primary.endpoint).port);
    const revived = await mockS3({ bucket: 'primary', region: 'auto', credentials: CREDENTIALS, port });
    revived.objects.set(key, Buffer.from('kept'));
    try {
      await env.services.files.delete('tenant-a', kept.id, env.hostA);
      assert.equal(revived.objects.has(key), false);
      assert.ok((await env.db.collection<{ bytesReleasedAt?: string }>('files').get(kept.id))?.bytesReleasedAt);
      // A second retry is a no-op.
      await env.services.files.delete('tenant-a', kept.id, env.hostA);
    } finally {
      await revived.close();
    }
  } finally {
    await env.archive.close();
  }
});

test('lifecycle: bytes named by another live record are kept when one record is deleted', async () => {
  const env = await environment({ default: 'primary' });
  try {
    const original = await env.services.files.upload({ name: 'shared.txt', data: Buffer.from('shared') } as never, env.hostA);
    const alias = await env.services.files.create({ name: 'alias.txt', size: original.size, storageKey: original.storageKey } as never, env.hostA);
    await env.services.files.delete('tenant-a', original.id, env.hostA);
    assert.ok(env.primary.objects.has(original.storageKey), 'still named by a live record');
    assert.ok((await env.db.collection<{ bytesReleasedAt?: string }>('files').get(original.id))?.bytesReleasedAt, 'the deleted record\'s claim is released');
    assert.equal((await env.services.files.references('tenant-a', original.storageKey, env.hostA)).live[0], alias.id);
  } finally {
    await env.close();
  }
});

test('destination policy: a files-scoped policy admits the operator\'s loopback store; without it the store is refused', async () => {
  const store = await mockS3({ bucket: 'primary', region: 'auto', credentials: CREDENTIALS });
  const custody = new MemoryCustody();
  await custody.store({ reference: { secretId: 'primary', tenantId: 'tenant-a' }, value: CREDENTIALS.secretAccessKey, context: { tenantId: 'tenant-a', principalId: 'host', purpose: 'test', authorizationRef: 'setup' } });
  const authority = new TestAuthority({ allowAll: true });
  const base = createServices({ memory: true, namespace: `policy-${crypto.randomUUID()}`, application: 'meetings', authorizer: authority } as never);
  const open = (files: Record<string, unknown>) => createServices({
    db: base.db, application: 'meetings', authorizer: authority, credentials: custody,
    files: { objectStore: false, objectStores: [{ provider: 's3', id: 'primary', bucket: 'primary', region: 'auto', endpoint: store.endpoint, accessKeyId: CREDENTIALS.accessKeyId, credentialRef: 'credential-ref:primary' }], placement: { default: 'primary' }, ...files },
  } as never) as AppPortServices;
  try {
    const strict = open({});
    const host = strict.identify({ principalId: 'host-1', principalType: 'user', tenantId: 'tenant-a' })!;
    await assert.rejects(strict.files.upload({ name: 'a.txt', data: Buffer.from('a') } as never, host), /private, loopback/);
    assert.equal(store.objects.size, 0);
    const admitted = open({ destinationPolicy: { allowPrivateNetworks: true } });
    const file = await admitted.files.upload({ name: 'a.txt', data: Buffer.from('a') } as never, admitted.identify({ principalId: 'host-1', principalType: 'user', tenantId: 'tenant-a' })!);
    assert.ok(store.objects.has(file.storageKey));
  } finally {
    await store.close();
  }
});
