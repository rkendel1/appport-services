/**
 * The application's files (`FileService`), as a hosted provider needs them: to read one that a caller handed over, and
 * to keep one that arrived from outside. It adds no storage and no authority. What a provider reads during a call is
 * read as whoever made that call, so it can hand over nothing that they could not read themselves; what it keeps is
 * kept as the application's service principal. AuthBoundry decides both, and both leave the usual evidence.
 */
import { FileNotFoundError } from '../files/index.js';
import { ServiceAuthorityError } from '../authority/errors.js';
import type { ServiceGateway } from '../authority/gateway.js';
import type { FileService } from '../files/service.js';
import { callScope } from './store.js';

export interface ProviderFile { readonly name: string; readonly contentType?: string; readonly size: number; readonly content: Uint8Array }
/** A file that arrived. Its bytes are asked for in parts, so that a large one is never in memory as a whole. */
export interface ProviderFileInput {
  readonly name: string;
  readonly contentType?: string;
  readonly size: number;
  /** For the policy: whose files these are, for example `imessage:support`. */
  readonly owner: string;
  readonly metadata?: Readonly<Record<string, string>>;
  read(offset: number, length: number): Promise<Uint8Array>;
  /** What `note` was last given for this file, if an earlier attempt was interrupted. */
  readonly resume?: string | undefined;
  note(state: string): Promise<void>;
}
export interface ProviderFiles {
  /** Null when there is no such file for the caller of the current provider call. */
  read(id: string): Promise<ProviderFile | null>;
  /** Resolves when the file is ready. Interrupted, it goes on with the parts that are missing, and never makes a second file. */
  write(file: ProviderFileInput, as: { readonly tenant?: string | undefined }): Promise<{ readonly id: string; readonly url?: string }>;
}

export interface ProviderFilesOptions {
  /** `sweep` deletes what arrived after so many days. Default: never. */
  readonly keepDays?: number;
  /** Where the application itself serves a file to whoever may read it. It goes into the reference that the provider gives out. */
  readonly url?: (id: string) => string;
}

/** `services` is asked for when it is needed: the provider is configured before the services exist. */
export function providerFiles(services: () => { readonly files: FileService; readonly gateway: ServiceGateway }, options: ProviderFilesOptions = {}): ProviderFiles {
  if (options.keepDays !== undefined && !(options.keepDays > 0)) throw new TypeError('keepDays must be a positive number');
  const kept = (id: string) => ({ id, ...(options.url ? { url: options.url(id) } : {}) });
  return {
    async read(id) {
      const scope = callScope.getStore();
      if (!scope) throw new Error('A provider reads files for the caller of a call, and there is none');
      try {
        const { file, bytes } = await services().files.download(scope.tenantId, id, scope.caller);
        return { name: file.name, ...(file.contentType ? { contentType: file.contentType } : {}), size: bytes.byteLength, content: bytes };
      } catch (error) {
        if (error instanceof FileNotFoundError || (error instanceof ServiceAuthorityError && error.code === 'DENIED')) return null;
        throw error;
      }
    },

    async write(file, { tenant }) {
      if (!tenant) throw new TypeError('Files belong to a tenant: configure the provider with one');
      const { files, gateway } = services();
      const as = gateway.servicePrincipal(tenant);
      const described = {
        tenantId: tenant, name: file.name, owner: file.owner, ...(file.contentType ? { contentType: file.contentType } : {}), ...(file.metadata ? { metadata: { ...file.metadata } } : {}),
        ...(options.keepDays !== undefined ? { expiresAt: new Date(Date.now() + options.keepDays * 86_400_000).toISOString() } : {}),
      };
      // A resumable upload has at least one byte.
      if (file.size === 0) return kept((await files.upload({ ...described, data: new Uint8Array() }, as)).id);
      let upload = file.resume ? await files.uploadStatus(tenant, file.resume, as).catch((error: unknown) => { if (error instanceof FileNotFoundError) return undefined; throw error; }) : undefined;
      if (upload?.status === 'completed') return kept(upload.fileId);
      const resumed = upload?.status === 'open' && upload.size === file.size && upload.expiresAt > new Date().toISOString();
      if (!resumed) {
        upload = await files.beginUpload({ ...described, size: file.size }, as);
        await file.note(upload.uploadId);
      }
      const { uploadId, partSize, missingParts } = upload!;
      try {
        for (const part of missingParts) {
          const offset = (part - 1) * partSize;
          await files.uploadPart(tenant, uploadId, part, await file.read(offset, Math.min(partSize, file.size - offset)), as);
        }
        return kept((await files.completeUpload(tenant, uploadId, as)).id);
      } catch (error) {
        // One that cannot be finished must not be tried for ever. If it cannot be ended either, the storage is away, and it can go on later.
        if (resumed) await files.abortUpload(tenant, uploadId, as).catch(() => undefined);
        throw error;
      }
    },
  };
}
