/**
 * Durable integration state on the services' FeltDB instance. Every collection here is service-owned
 * (`SERVICE_OWNED_COLLECTIONS`): applications cannot write them directly.
 *
 *   integration_connections      one row per connection: state, scopes, credential reference (never material)
 *   integration_authorizations   started OAuth authorizations, keyed by sha256(state); single use
 *   integration_calls            the external-effect record of every provider call (`ExternalCallRecorder`)
 *   integration_idempotency      idempotency claims and records for provider calls (`IdempotencyStore`)
 */
import { AsyncLocalStorage } from 'node:async_hooks';
import { createHash } from 'node:crypto';

import {
  isIdempotencyClaim,
  notSettleable,
  isSettleable,
  validSettlement,
  type ExternalCallFinish,
  type ExternalCallRecord,
  type ExternalCallRecorder,
  type ExternalCallSettlement,
  type ExternalCallStart,
  type IdempotencyClaim,
  type IdempotencyClaimResult,
  type IdempotencyEntry,
  type IdempotencyRecord,
  type IdempotencyStore,
} from '@appport/core';
import { ConditionalConflictError, type StateFirstDB } from '@feltdb/core';

import { boundedFind } from '../storage/bounded.js';
import type { VerifiedPrincipal } from '../authority/principal.js';
import type { ConnectionState } from './lifecycle.js';
import type { IntegrationConnection, PendingAuthorization } from './models.js';

export const INTEGRATION_CONNECTIONS_COLLECTION = 'integration_connections';
export const INTEGRATION_AUTHORIZATIONS_COLLECTION = 'integration_authorizations';
export const INTEGRATION_CALLS_COLLECTION = 'integration_calls';
export const INTEGRATION_IDEMPOTENCY_COLLECTION = 'integration_idempotency';

export const INTEGRATION_COLLECTIONS = [
  INTEGRATION_CONNECTIONS_COLLECTION,
  INTEGRATION_AUTHORIZATIONS_COLLECTION,
  INTEGRATION_CALLS_COLLECTION,
  INTEGRATION_IDEMPOTENCY_COLLECTION,
] as const;

const MAX_LIST = 1000;

function isConflict(error: unknown): boolean {
  return error instanceof ConditionalConflictError || (error as { code?: unknown })?.code === 'PRECONDITION_FAILED';
}

/** Creates a record, or returns false when the id is taken. */
async function createIfAbsent(db: StateFirstDB, collection: string, id: string, value: Record<string, unknown>): Promise<boolean> {
  try {
    await db.transaction({ operations: [{ collection, id, requireAbsent: true, value }] });
    return true;
  } catch (error) {
    if (isConflict(error)) return false;
    throw error;
  }
}

export class IntegrationConnectionStore {
  constructor(private readonly db: StateFirstDB) {}

  private get collection() {
    return this.db.collection<IntegrationConnection>(INTEGRATION_CONNECTIONS_COLLECTION);
  }

  async create(connection: IntegrationConnection): Promise<void> {
    if (!(await createIfAbsent(this.db, INTEGRATION_CONNECTIONS_COLLECTION, connection.id, { ...connection }))) {
      throw new Error(`Connection ${connection.id} already exists`);
    }
  }

  /** The connection, only when it belongs to this tenant and application. */
  async get(tenantId: string, applicationId: string, id: string): Promise<IntegrationConnection | null> {
    const row = await this.collection.get(id);
    return row && row.tenantId === tenantId && row.applicationId === applicationId ? row : null;
  }

  async list(tenantId: string, applicationId: string, filter: { readonly provider?: string; readonly personId?: string; readonly state?: ConnectionState } = {}, limit = MAX_LIST): Promise<IntegrationConnection[]> {
    const where: Record<string, unknown> = { tenantId, applicationId };
    if (filter.provider) where.provider = filter.provider;
    if (filter.personId) where.personId = filter.personId;
    if (filter.state) where.state = filter.state;
    const rows = await boundedFind<IntegrationConnection>(this.db, INTEGRATION_CONNECTIONS_COLLECTION, where, Math.min(limit, MAX_LIST));
    return rows.sort((a, b) => a.createdAt.localeCompare(b.createdAt) || a.id.localeCompare(b.id));
  }

  /** Compare-and-set: null when another writer moved the record past `expectedVersion` (or it is another tenant's). */
  async update(tenantId: string, id: string, expectedVersion: number, changes: Partial<IntegrationConnection>): Promise<IntegrationConnection | null> {
    const current = await this.collection.get(id);
    if (!current || current.tenantId !== tenantId) return null;
    const result = await this.collection.updateIfVersion(id, expectedVersion, changes);
    return result.updated && result.item ? result.item : null;
  }
}

export class IntegrationAuthorizationStore {
  constructor(private readonly db: StateFirstDB) {}

  async create(pending: PendingAuthorization): Promise<void> {
    if (!(await createIfAbsent(this.db, INTEGRATION_AUTHORIZATIONS_COLLECTION, pending.id, { ...pending }))) {
      throw new Error('Authorization state collision');
    }
  }

  async get(id: string): Promise<PendingAuthorization | null> {
    return this.db.collection<PendingAuthorization>(INTEGRATION_AUTHORIZATIONS_COLLECTION).get(id);
  }

  /** Marks the authorization used. Exactly one of concurrent consumers gets it; the rest get null. */
  async consume(id: string, expectedVersion: number, at: string): Promise<PendingAuthorization | null> {
    const result = await this.db.collection<PendingAuthorization>(INTEGRATION_AUTHORIZATIONS_COLLECTION).updateIfVersion(id, expectedVersion, { consumedAt: at });
    return result.updated && result.item ? result.item : null;
  }
}

/** What the integration host knows about the call in progress; read by the recorder and idempotency store. */
export interface IntegrationCallScope {
  readonly tenantId: string;
  readonly applicationId: string;
  readonly connectionId: string;
  readonly provider: string;
  readonly requestId: string;
  readonly decisionId: string;
  readonly principalId: string;
  /** Whoever made the call, with every limit that their identity has. Never stored. */
  readonly caller: VerifiedPrincipal;
}

export const callScope = new AsyncLocalStorage<IntegrationCallScope>();

/** A call record as stored: the core record plus the connection and decision it ran under. */
export type IntegrationCallRecord = ExternalCallRecord & {
  readonly tenantId: string;
  readonly applicationId: string;
  readonly connectionId: string;
  readonly decisionId: string;
  readonly __version?: number;
};

/**
 * The durable `ExternalCallRecorder` for provider calls. `started` is written before the effect (core
 * attempts nothing if it fails); settlement is added once, never rewriting the recorded outcome.
 */
export class IntegrationCallRecorder implements ExternalCallRecorder {
  constructor(private readonly db: StateFirstDB) {}

  private get collection() {
    return this.db.collection<IntegrationCallRecord>(INTEGRATION_CALLS_COLLECTION);
  }

  async started(call: ExternalCallStart): Promise<void> {
    const scope = callScope.getStore();
    if (!scope) throw new Error('A provider call started outside the integration host');
    const record: IntegrationCallRecord = {
      ...call,
      tenantId: scope.tenantId,
      applicationId: scope.applicationId,
      connectionId: scope.connectionId,
      decisionId: scope.decisionId,
    };
    if (!(await createIfAbsent(this.db, INTEGRATION_CALLS_COLLECTION, call.id, JSON.parse(JSON.stringify(record)) as Record<string, unknown>))) {
      throw new Error(`Call ${call.id} was already started`);
    }
  }

  async finished(call: ExternalCallFinish): Promise<void> {
    await this.collection.update(call.id, { outcome: call.outcome, finishedAt: call.finishedAt, ...(call.error ? { error: { code: call.error.code, message: call.error.message.slice(0, 500) } } : {}) });
  }

  async get(id: string): Promise<IntegrationCallRecord | null> {
    return this.collection.get(id);
  }

  async settle(id: string, settlement: ExternalCallSettlement): Promise<ExternalCallRecord> {
    const valid = validSettlement(settlement);
    const current = await this.collection.get(id);
    if (!isSettleable(current)) throw notSettleable(current, id);
    const result = await this.collection.updateIfVersion(id, current!.__version ?? 1, { settlement: JSON.parse(JSON.stringify(valid)) });
    if (!result.updated || !result.item) throw notSettleable(await this.collection.get(id), id);
    return result.item;
  }

  async list(tenantId: string, applicationId: string, filter: { readonly connectionId?: string } = {}, limit = 100): Promise<IntegrationCallRecord[]> {
    const where: Record<string, unknown> = { tenantId, applicationId };
    if (filter.connectionId) where.connectionId = filter.connectionId;
    const rows = await boundedFind<IntegrationCallRecord>(this.db, INTEGRATION_CALLS_COLLECTION, where, MAX_LIST);
    return rows.sort((a, b) => b.startedAt.localeCompare(a.startedAt)).slice(0, Math.max(1, Math.min(limit, MAX_LIST)));
  }
}

interface StoredIdempotencyEntry {
  readonly id: string;
  readonly scope: string;
  readonly requestId: string;
  readonly expiresAt: number;
  readonly released?: boolean;
  readonly entry: IdempotencyEntry;
  readonly __version?: number;
}

/**
 * A durable `IdempotencyStore` for provider calls. Keys are namespaced by tenant and connection, so the
 * same caller key in two tenants (or on two connections) never meets; the key the provider sends is the
 * caller's own, unchanged. `claim` is an atomic create-if-absent (FeltDB `requireAbsent`), and an
 * expired or released entry is replaced only by compare-and-set, so concurrent claims yield one winner.
 */
export class IntegrationIdempotencyStore implements IdempotencyStore {
  constructor(private readonly db: StateFirstDB, private readonly now: () => number = Date.now) {}

  private get collection() {
    return this.db.collection<StoredIdempotencyEntry>(INTEGRATION_IDEMPOTENCY_COLLECTION);
  }

  private scope(): string {
    const scope = callScope.getStore();
    if (!scope) throw new Error('An idempotent provider call ran outside the integration host');
    return `${scope.tenantId}\u0000${scope.applicationId}\u0000${scope.connectionId}`;
  }

  private id(key: string): string {
    return createHash('sha256').update(`${this.scope()}\u0000${key}`).digest('hex');
  }

  private live(row: StoredIdempotencyEntry | null): boolean {
    return !!row && !row.released && row.expiresAt > this.now();
  }

  async get(key: string): Promise<IdempotencyRecord | undefined> {
    const row = await this.collection.get(this.id(key));
    return row && this.live(row) && !isIdempotencyClaim(row.entry) ? row.entry as IdempotencyRecord : undefined;
  }

  async set(record: IdempotencyRecord): Promise<void> {
    const id = this.id(record.key);
    await this.collection.put({ id, scope: this.scope(), requestId: record.requestId, expiresAt: record.expiresAt, released: false, entry: JSON.parse(JSON.stringify(record)) as IdempotencyRecord }, id);
  }

  async claim(claim: IdempotencyClaim): Promise<IdempotencyClaimResult> {
    const id = this.id(claim.key);
    const value = { id, scope: this.scope(), requestId: claim.requestId, expiresAt: claim.expiresAt, released: false, entry: { ...claim } };
    if (await createIfAbsent(this.db, INTEGRATION_IDEMPOTENCY_COLLECTION, id, value)) return 'claimed';
    const existing = await this.collection.get(id);
    if (existing && this.live(existing)) return existing.entry;
    if (!existing) return (await createIfAbsent(this.db, INTEGRATION_IDEMPOTENCY_COLLECTION, id, value)) ? 'claimed' : this.claimResultAfterRace(id);
    // Expired or released: take it over by compare-and-set, so only one concurrent claimer wins.
    const result = await this.collection.updateIfVersion(id, existing.__version ?? 1, value);
    return result.updated ? 'claimed' : this.claimResultAfterRace(id);
  }

  private async claimResultAfterRace(id: string): Promise<IdempotencyClaimResult> {
    const winner = await this.collection.get(id);
    if (winner && this.live(winner)) return winner.entry;
    throw new Error('Idempotency claim lost a race and the winner is gone; retry the request');
  }

  async release(target: { key: string; requestId: string }): Promise<void> {
    const id = this.id(target.key);
    const row = await this.collection.get(id);
    if (!row || row.released || !isIdempotencyClaim(row.entry) || row.entry.requestId !== target.requestId) return;
    await this.collection.updateIfVersion(id, row.__version ?? 1, { released: true });
  }

  async findByRequestId(requestId: string): Promise<IdempotencyEntry | undefined> {
    const rows = await boundedFind<StoredIdempotencyEntry>(this.db, INTEGRATION_IDEMPOTENCY_COLLECTION, { scope: this.scope(), requestId }, 10);
    return rows.find((row) => this.live(row))?.entry;
  }

  async peek(key: string): Promise<IdempotencyEntry | undefined> {
    const row = await this.collection.get(this.id(key));
    return row && this.live(row) ? row.entry : undefined;
  }
}
