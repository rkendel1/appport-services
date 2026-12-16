import type { FileObjectStore } from './objects.js';
import { S3ObjectStore, type S3ObjectStoreOptions } from './s3.js';

/**
 * A storage destination described as data: what a host's configuration names (`provider`, an
 * `id` for placement, and the provider's non-secret settings). The secret is never part of it,
 * only a `credentialRef` into custody. Runtimes (FeltKit, AppBoundry) pass these through without
 * any provider-specific code; the adapter is chosen here.
 */
export type ObjectStoreConfig = { readonly provider: 's3'; readonly id: string } & Omit<S3ObjectStoreOptions, 'id'>;

/** The providers `createObjectStore` knows. */
export const OBJECT_STORE_PROVIDERS = Object.freeze(['s3'] as const);

/** The adapter for a configured destination. Unknown providers and malformed settings are refused. */
export function createObjectStore(config: ObjectStoreConfig): FileObjectStore {
  if (!config || typeof config !== 'object') throw new TypeError('An object store configuration must be an object');
  if (typeof config.id !== 'string' || !config.id) throw new TypeError('An object store configuration needs an id');
  switch (config.provider) {
    case 's3': {
      const { provider: _provider, ...options } = config;
      return new S3ObjectStore(options);
    }
    default:
      throw new TypeError(`Unknown object store provider "${String((config as { provider?: unknown }).provider)}" (known: ${OBJECT_STORE_PROVIDERS.join(', ')})`);
  }
}
