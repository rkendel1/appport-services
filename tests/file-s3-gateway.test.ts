import assert from 'node:assert/strict';
import { createHash } from 'node:crypto';
import { readFileSync } from 'node:fs';
import test from 'node:test';

import { createServices, S3ObjectStore, type AppPortServices } from '../src/index.js';
import { TestAuthority } from './support/authority.js';
import { MemoryCustody } from './support/custody.js';

/**
 * The files capability against a real S3-compatible gateway (not a mock). Runs when
 * APPPORT_S3_TEST_ENDPOINT names the gateway and APPPORT_S3_TEST_CREDENTIALS_FILE names a file
 * with ROOT_ACCESS_KEY=... and ROOT_SECRET_KEY=... lines; buckets `files-primary` and
 * `files-archive` must exist. Otherwise the test is skipped (reported as skipped, never passed).
 */
const endpoint = process.env.APPPORT_S3_TEST_ENDPOINT;
const credentialsFile = process.env.APPPORT_S3_TEST_CREDENTIALS_FILE;
const skip = !endpoint || !credentialsFile ? 'APPPORT_S3_TEST_ENDPOINT and APPPORT_S3_TEST_CREDENTIALS_FILE are not set' : false;
const sha256 = (value: string | Buffer) => `sha256:${createHash('sha256').update(value).digest('hex')}`;

function open(): { services: AppPortServices; host: NonNullable<ReturnType<AppPortServices['identify']>>; reopen(defaultStore: string): AppPortServices; secretKey: string } {
  const values = Object.fromEntries(readFileSync(credentialsFile!, 'utf8').trim().split('\n').map((line) => line.split('=') as [string, string]));
  const accessKeyId = values.ROOT_ACCESS_KEY!;
  const secretKey = values.ROOT_SECRET_KEY!;
  const custody = new MemoryCustody();
  for (const secretId of ['primary', 'archive']) {
    void custody.store({ reference: { secretId, tenantId: 'tenant-a' }, value: secretKey, context: { tenantId: 'tenant-a', principalId: 'host', purpose: 'test', authorizationRef: 'setup' } });
  }
  const authority = new TestAuthority({ allowAll: true });
  const db = (createServices({ memory: true, namespace: `s3gw-${crypto.randomUUID()}`, application: 'meetings', authorizer: authority } as never) as AppPortServices).db;
  const stores = () => [
    new S3ObjectStore({ id: 'primary', bucket: 'files-primary', region: 'us-east-1', endpoint, accessKeyId, credentialRef: 'credential-ref:primary', minPartSize: 1 }),
    new S3ObjectStore({ id: 'archive', bucket: 'files-archive', region: 'us-east-1', endpoint, accessKeyId, credentialRef: 'credential-ref:archive', minPartSize: 1 }),
  ];
  const reopen = (defaultStore: string) => createServices({
    db, application: 'meetings', authorizer: authority, credentials: custody, outboundDestinationPolicy: { allowPrivateNetworks: true },
    files: { objectStore: false, objectStores: stores(), placement: { default: defaultStore, categories: { exports: 'archive' } } },
  } as never) as AppPortServices;
  const services = reopen('primary');
  return { services, host: services.identify({ principalId: 'host-1', principalType: 'user', tenantId: 'tenant-a' })!, reopen, secretKey };
}

test('real S3 gateway: direct upload with signed constraints, verified completion, original-placement download, delete', { skip }, async () => {
  const { services, host, reopen, secretKey } = open();
  const body = Buffer.from(`direct bytes ${crypto.randomUUID()}`);
  const { file, upload } = await services.files.createUploadUrl({ name: 'notes.txt', contentType: 'text/plain', size: body.byteLength, checksum: sha256(body) } as never, host);
  assert.equal(JSON.stringify(upload).includes(secretKey), false, 'no credential in the target');
  // The gateway enforces what was signed.
  const wrongLength = await fetch(upload.url, { method: 'PUT', body: Buffer.concat([body, Buffer.from('!')]), headers: upload.headers });
  assert.equal(wrongLength.status, 403, 'a different length is refused by the store');
  const wrongType = await fetch(upload.url, { method: 'PUT', body, headers: { ...upload.headers, 'content-type': 'text/html' } });
  assert.equal(wrongType.status, 403, 'a different content type is refused by the store');
  const missingHeaders = await fetch(upload.url, { method: 'PUT', body });
  assert.equal(missingHeaders.status, 403, 'the required headers must be sent');
  const put = await fetch(upload.url, { method: 'PUT', body, headers: upload.headers });
  assert.equal(put.status, 200);
  const overwrite = await fetch(upload.url, { method: 'PUT', body: Buffer.from('x'.repeat(body.byteLength)), headers: upload.headers });
  assert.equal(overwrite.status, 412, 'no overwrite once the object exists');
  const ready = await services.files.confirmUpload('tenant-a', file.id, host);
  assert.equal(ready.status, 'ready');
  assert.equal(ready.checksum, sha256(body));
  assert.deepEqual(await services.files.confirmUpload('tenant-a', file.id, host), ready, 'idempotent');
  // Placement changes; the file stays where it was put.
  const changed = reopen('archive');
  const elsewhere = await changed.files.upload({ name: 'b.txt', data: Buffer.from('b') } as never, host);
  assert.equal(elsewhere.objectStore, 'archive');
  const link = await changed.files.createDownloadUrl('tenant-a', file.id, host, { expiresInSeconds: 60 });
  assert.match(link.url, /\/files-primary\//);
  const got = await fetch(link.url);
  assert.equal(got.status, 200);
  assert.ok(Buffer.from(await got.arrayBuffer()).equals(body));
  const tampered = await fetch(link.url.replace(/X-Amz-Expires=\d+/, 'X-Amz-Expires=3600'));
  assert.equal(tampered.status, 403, 'a tampered grant is refused');
  const repointed = await fetch(link.url.replace(file.id, elsewhere.id));
  assert.equal(repointed.status, 403, 'a grant cannot be re-pointed at another key');
  await changed.files.delete('tenant-a', file.id, host);
  assert.equal((await fetch(link.url)).status, 404, 'delete removed the object from its original store');
  await changed.files.delete('tenant-a', elsewhere.id, host);
});

test('real S3 gateway: a checksum mismatch is detected by reading the stored object, and the upload is discarded', { skip }, async () => {
  const { services, host } = open();
  const body = Buffer.from('actual bytes!!');
  const { file, upload } = await services.files.createUploadUrl({ name: 'n.txt', contentType: 'text/plain', size: body.byteLength, checksum: sha256('claimed bytes!') } as never, host);
  assert.equal((await fetch(upload.url, { method: 'PUT', body, headers: upload.headers })).status, 200);
  await assert.rejects(services.files.confirmUpload('tenant-a', file.id, host), /do not match the declared checksum/);
  assert.equal((await fetch(upload.url, { method: 'PUT', body, headers: upload.headers })).status, 200, 'the object was removed, so the still-live URL can write once more...');
  await assert.rejects(services.files.confirmUpload('tenant-a', file.id, host), /not found/i, '...but the intent is closed; the sweep removes that object after the URL expires');
});
