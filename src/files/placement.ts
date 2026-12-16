/**
 * Storage placement: which configured object store receives a new file's
 * bytes. Placement is decided once, when an upload begins, and persisted on
 * the file record (`File.placement`, `File.objectStore`). Reads, downloads and
 * deletes always use the recorded store; changing the configuration places
 * new files elsewhere and never moves existing ones (relocation is a separate,
 * explicit operation).
 */

/** The level of configuration a placement came from, most specific first. */
export type StoragePlacementRule = 'override' | 'category' | 'environment' | 'application' | 'organization' | 'default';

/** Precedence, highest first. A level without a matching entry inherits from the next. */
export const STORAGE_PLACEMENT_PRECEDENCE: readonly StoragePlacementRule[] = ['override', 'category', 'environment', 'application', 'organization', 'default'];

export interface StoragePlacementRequest {
  /** The tenant (organization) the file belongs to. */
  readonly tenantId: string;
  readonly applicationId: string;
  /** Deployment environment of the service (for example `production`), when the host names one. */
  readonly environment?: string;
  /** Caller-declared file category (for example `avatars`, `exports`). */
  readonly category?: string;
  /**
   * An explicit destination the caller asks for. Honoured only for stores the
   * configuration lists as overridable, and only when AuthBoundry allows the
   * write with the `placementOverride` resource attribute.
   */
  readonly override?: string;
}

/** An immutable placement decision, persisted with the file. */
export interface StoragePlacement {
  /** Object store id (a configured destination). */
  readonly store: string;
  /** Which configuration level chose it. */
  readonly rule: StoragePlacementRule;
  /** The entry that matched at that level (tenant id, application id, environment or category). */
  readonly key?: string;
}

export interface StoragePlacementResolver {
  /** Every store id the resolver can return (checked against the configured stores at start). */
  readonly stores: readonly string[];
  resolve(request: StoragePlacementRequest): StoragePlacement;
}

/**
 * Declarative placement configuration. Each level maps a key to a store id.
 * Precedence: explicit override, then category, environment, application,
 * organization (tenant), then the platform default.
 */
export interface StoragePlacementConfig {
  /** Platform default store id. */
  readonly default: string;
  /** Tenant id → store id. */
  readonly organizations?: Readonly<Record<string, string>>;
  /** Application id → store id. */
  readonly applications?: Readonly<Record<string, string>>;
  /** Environment name → store id. */
  readonly environments?: Readonly<Record<string, string>>;
  /** File category → store id. */
  readonly categories?: Readonly<Record<string, string>>;
  /** Store ids a caller may request explicitly (still subject to authorization). Default: none. */
  readonly overridable?: readonly string[];
}

export class PlacementError extends Error {
  constructor(message: string) { super(message); this.name = 'PlacementError'; }
}

const KEY = /^[A-Za-z0-9][A-Za-z0-9._:-]{0,127}$/;

/** Validates a category or store id: short, printable, no separators that could reach a storage key. */
export function validPlacementKey(value: unknown): value is string {
  return typeof value === 'string' && KEY.test(value);
}

/** Resolves placement from a `StoragePlacementConfig`. Deterministic: the same request always gives the same answer. */
export class ConfiguredPlacementResolver implements StoragePlacementResolver {
  readonly stores: readonly string[];
  private readonly config: StoragePlacementConfig;

  constructor(config: StoragePlacementConfig) {
    if (!config || !validPlacementKey(config.default)) throw new PlacementError('placement.default must name an object store');
    const levels = { organizations: config.organizations, applications: config.applications, environments: config.environments, categories: config.categories };
    const stores = new Set<string>([config.default]);
    for (const [level, entries] of Object.entries(levels)) {
      if (entries === undefined) continue;
      if (!entries || typeof entries !== 'object' || Array.isArray(entries)) throw new PlacementError(`placement.${level} must map names to store ids`);
      for (const [key, store] of Object.entries(entries)) {
        if (!key || key.length > 256) throw new PlacementError(`placement.${level} has an invalid key`);
        if (!validPlacementKey(store)) throw new PlacementError(`placement.${level}.${key} must name an object store`);
        stores.add(store);
      }
    }
    for (const store of config.overridable ?? []) {
      if (!validPlacementKey(store)) throw new PlacementError('placement.overridable must list store ids');
      stores.add(store);
    }
    this.config = structuredClone(config);
    Object.freeze(this.config);
    this.stores = [...stores];
  }

  resolve(request: StoragePlacementRequest): StoragePlacement {
    const c = this.config;
    if (request.override !== undefined) {
      if (!validPlacementKey(request.override) || !(c.overridable ?? []).includes(request.override)) throw new PlacementError(`Placement "${String(request.override)}" cannot be requested explicitly`);
      return { store: request.override, rule: 'override', key: request.override };
    }
    const pick = (rule: StoragePlacementRule, entries: Readonly<Record<string, string>> | undefined, key: string | undefined): StoragePlacement | undefined =>
      key !== undefined && entries && Object.hasOwn(entries, key) ? { store: entries[key]!, rule, key } : undefined;
    return pick('category', c.categories, request.category)
      ?? pick('environment', c.environments, request.environment)
      ?? pick('application', c.applications, request.applicationId)
      ?? pick('organization', c.organizations, request.tenantId)
      ?? { store: c.default, rule: 'default' };
  }
}
