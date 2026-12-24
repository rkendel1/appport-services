# Files: bytes, object storage, uploads, quotas, lifecycle

`FileService` keeps file records (metadata) and, from 0.21.0, the bytes. Every operation is a
gateway effect (`files.read`, `files.write`, `files.delete`) with an `operation` resource attribute,
and every object-store call is part of that effect's evidence (`provider` = the store id,
`credentialRef` for S3).

## Object stores

| Store | Bytes live in | Presigned URLs |
| --- | --- | --- |
| `FeltDbObjectStore` (default) | the services' FeltDB instance, in chunk records (`file_object_chunks`, 512 KiB raw each, under a managed authority's 1 MiB request cap) with a manifest (`file_objects`) | no |
| `S3ObjectStore({ bucket, region, endpoint?, forcePathStyle?, accessKeyId, credentialRef, prefix?, minPartSize? })` | AWS S3 or an S3-compatible store (Cloudflare R2: `endpoint: 'https://<account>.r2.cloudflarestorage.com', region: 'auto'`; MinIO) | yes |

`createServices({ files: { objectStore, quota, presignExpiresSeconds?, uploadExpiresSeconds?, partSize? } })`;
`objectStore: false` keeps metadata only. The S3 secret access key is a `credential-ref` into custody
(a string, or `{ secretAccessKey, sessionToken? }`), resolved per operation. Requests are signed with
AWS Signature Version 4 implemented here (`signAwsRequest`, `presignAwsUrl`, `verifyAwsSignature`),
verified against AWS's published examples.

The default store is for trials and small files. FeltDB has its records in memory: a host that had stored 200 MiB used 970 MiB,
also after a restart, and 4 to 5 bytes of disk for each byte ([measured](integrations/IMESSAGE.md#what-it-costs)). Use an object
store for anything larger.

## Operations

| Method | Capability / `operation` | |
| --- | --- | --- |
| `upload({ name, data \| dataBase64, contentType?, owner?, metadata?, retainUntil?, expiresAt? })` | `files.write` / `upload` | one call, up to `MAX_INLINE_UPLOAD_BYTES` (64 MiB) |
| `download(tenantId, id)` → `{ file, bytes }` | `files.read` / `download` | |
| `createUploadUrl({ name, size, contentType?, checksum?, category?, placement?, ... , expiresInSeconds? })` → `{ file, upload }`, then `confirmUpload(tenantId, fileId)` | `files.write` / `presign-upload`, `confirm-upload` | S3; direct upload (below); the file is `pending` until the stored object is verified |
| `createDownloadUrl(tenantId, id, { expiresInSeconds?, filename? })` | `files.read` / `presign-download` | S3 |
| `beginUpload({ name, size, partSize?, ... })` → `FileUploadView` | `files.write` / `upload` | resumable |
| `uploadPart(tenantId, uploadId, partNumber, bytes \| base64)` | `files.write` / `upload-part` | re-sending a part replaces it |
| `createPartUploadUrl(tenantId, uploadId, partNumber)` | `files.write` / `presign-part` | S3 |
| `uploadStatus(tenantId, uploadId)` → `{ receivedParts, missingParts, ... }` | `files.read` / `upload-status` | resume after a failure or restart |
| `completeUpload(tenantId, uploadId, { parts? })` | `files.write` / `complete-upload` | `parts`: ETags of presigned parts |
| `abortUpload(tenantId, uploadId)` | `files.write` / `abort-upload` | releases parts and quota |
| `usage(tenantId)` → `{ bytes, files, quota? }` | `files.read` / `usage` | |
| `sweep(tenantId, { limit? })` → `{ deleted, retained, abortedUploads, releasedBytes?, complete }` | `files.delete` / `lifecycle` | run it from a schedule |

Through `invoke`, the same operations are `files.write` / `files.read` / `files.delete` with
`operation` in the input (bytes as `dataBase64`).

Resumable uploads are durable (`file_uploads`): the session holds the store's multipart upload id,
the part size and every part received. Each part except the last is exactly `partSize` bytes.

## Placement

Destinations can be described as data (`ObjectStoreConfig`: `{ provider: 's3', id, bucket, region,
endpoint?, forcePathStyle?, accessKeyId, credentialRef, prefix? }`) and built with `createObjectStore`;
`files.objectStores` accepts either form. Runtimes that host applications pass configurations
through and carry no provider code. Only `s3` (AWS S3 and S3-compatible stores) is provided.

A host may configure several object stores (`files.objectStores`, each with its own `id` and
credential) and a placement configuration that chooses where each **new** file's bytes go:

```ts
createServices({ files: {
  objectStores: [primaryS3, euS3, archiveS3],
  environment: 'production',
  placement: {
    default: 'primary',                       // platform default
    organizations: { 'tenant-eu': 'eu' },      // tenant (organization)
    applications: { meetings: 'primary' },     // application
    environments: { staging: 'archive' },      // environment
    categories: { exports: 'archive' },        // file category (the caller's `category`)
    overridable: ['archive'],                  // stores a caller may name in `placement`
  },
} });
```

Precedence, highest first: explicit override, category, environment, application, organization,
default (`STORAGE_PLACEMENT_PRECEDENCE`); a level without a matching entry inherits from the next.
Resolution is deterministic. An explicit `placement` is accepted only for stores listed in
`overridable`, and the write carries `placementOverride: <store>` as a resource attribute, so
AuthBoundry policy can refuse it; every byte write carries `placementRule`. A host may pass its own
`StoragePlacementResolver` instead of the configuration.

The decision is made once, when the upload begins, and persisted with the file (`objectStore`,
`provider`, `placement: { store, rule, key? }`, `category`) and its upload session. Downloads,
presigned downloads and deletes always use the recorded store. Changing the configuration places new
files elsewhere and never moves existing files or changes their ids; a store that still holds files
must stay configured. Moving existing bytes is a separate, explicit operation (not provided yet).

## Direct uploads (browser to storage)

`createUploadUrl` returns a presigned single `PUT` for the chosen store. The URL is short-lived
(`presignExpiresSeconds`, default 900) and signed over the exact length (`upload.size`; the client's
HTTP stack sends `Content-Length`), the declared content type, and `If-None-Match: *` (no overwrite
once the object exists). The client must send `upload.headers` exactly; a request that differs is
refused by the store. The object key is `<application>/<tenant>/<random uuid>`. No credential,
credential reference or session token is returned: the store's secret stays in custody and is used
only to sign. The bucket needs a CORS rule allowing `PUT` with `content-type` and `if-none-match`
from the application's origin; buckets stay private (downloads use presigned `GET`).

`confirmUpload` does not trust the client: it inspects the stored object and requires the declared
size, the declared content type (when the store reports one) and the checksum. The checksum is the
store's own when it reports one, otherwise the service reads the object and computes it (direct
uploads up to `MAX_VERIFIED_DIRECT_UPLOAD_BYTES`, 64 MiB; a larger direct upload may not declare a
checksum and is verified by size and type, larger files should use resumable uploads). The verified
checksum is recorded on the file. A mismatch, or an intent past its expiry, discards the upload and
releases its quota. Confirmation is idempotent: confirming a file that is already ready returns it.

An abandoned direct upload (aborted, rejected, or expired) whose URL might still be used is kept as
`aborting` until the URL has expired; `sweep` then removes whatever was written under the key and
marks it `aborted` (`releasedBytes`). Keys are only ever issued with an intent, so no object exists
without a record.

**Contract change (0.25):** the presigned upload is now constrained; a client that sent the `PUT`
without `upload.headers` is refused. FeltKit and AppBoundry did not use `createUploadUrl` before this.

## Quotas

`quota: { maxBytes?, maxFiles?, maxFileBytes? }`, or a function of the tenant. Usage (`file_usage`,
per tenant and application, compare-and-set) counts every file record and every upload in progress
(the declared size is reserved when the upload starts). A write that would exceed the quota is
refused with `QUOTA_EXCEEDED` (HTTP 413) before any byte is written.

## For providers

`providerFiles(() => services, { keepDays?, url? })` gives a hosted provider two operations on these files and nothing else:

| | As whom | |
| --- | --- | --- |
| `read(id)` | The caller of the provider call that is running (`files.read` / `download`) | `null` for a file that is not there and for one the caller may not read. Outside a call it refuses |
| `write(file, { tenant })` | The application's service principal (`files.write` / `upload`, `upload-part`, `complete-upload`) | A resumable upload. The provider keeps the upload's id with `note`; given it back as `resume`, the upload goes on with the missing parts, or answers with the file it had already become |

`owner` is the provider's to name (`imessage:<account>`), so a policy can say who reads those files. `metadata.sha256`
carries the checksum, which a multipart upload does not record by itself. `keepDays` sets `expiresAt`, so the files go when
`sweep` runs. `url` is where your application serves them: it is put into the reference that the provider gives out.
[`@appport/imessage`](../providers/imessage/README.md#with-attachments) is its first user.

## Retention and lifecycle

`retainUntil`: the file cannot be deleted before then (`DENIED`, reason `retention_active`); it can be
extended, never shortened. `expiresAt`: `sweep` deletes the file after then (once retention allows) and
releases its bytes when no other live file names the same storage key. Open uploads past their expiry
are aborted by `sweep`.

Deletion is a durable soft delete first (`deletedAt`), then the byte release. If the release fails
(the store is unreachable), the record stays deleted and not served, and holds its bytes until a
retry: calling `delete` again (an outbox's retry) or `sweep` releases them and records
`bytesReleasedAt`. Bytes that another live record still names are never deleted.
