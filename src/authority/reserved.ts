import { ServiceAuthorityError } from './errors.js';

/**
 * Collections owned by AppPort Services. Their records carry durable
 * identity (job and delivery principals), credential references, and
 * evidence, so application-level raw writes would let data become authority.
 * Only the services' own authorized paths write them.
 */
export const SERVICE_OWNED_COLLECTIONS: ReadonlySet<string> = new Set([
  'api_keys', 'api_key_prefixes', 'api_key_audit_events',
  'webhook_endpoints', 'webhook_deliveries', 'webhook_audit_events', 'webhook_integrations', 'inbound_webhook_events',
  'jobs', 'job_schedules', 'job_audit_events',
  'notifications', 'notification_deliveries', 'notification_audit_events',
  'files', 'file_audit_events', 'file_objects', 'file_object_chunks', 'file_uploads', 'file_usage',
  'ConfigurationVariables', 'ConfigurationSecrets', 'ConfigurationAuditEvents',
  'Secrets', 'SecretVersions', 'SecretAuditEvents',
  'intelligence_usage',
  'service_effect_evidence',
  'integration_connections', 'integration_authorizations', 'integration_calls', 'integration_idempotency', 'integration_subscriptions', 'integration_events', 'integration_inbound_events',
]);

export function assertApplicationCollection(name: string): void {
  if (SERVICE_OWNED_COLLECTIONS.has(name)) {
    throw new ServiceAuthorityError('DENIED', `Collection "${name}" is owned by AppPort Services; use the service capability instead of writing it directly`, { reason: 'reserved_collection' });
  }
}

/** Raw operation and contract paths that write records without naming a collection a guard could check. */
const UNGUARDED_WRITE_METHODS: ReadonlySet<string | symbol> = new Set(['applyOperations', 'synchronizeWith', 'executeCapabilityWithFailover', 'deployFlowSpec', 'defineCapability', 'stateContract']);
/** Methods whose first argument is a collection name. */
const NAMED_COLLECTION_METHODS: ReadonlySet<string | symbol> = new Set(['collection', 'acquire', 'search']);
/** Methods whose first argument is a request naming its `collection`. */
const REQUEST_COLLECTION_METHODS: ReadonlySet<string | symbol> = new Set(['query', 'explain', 'vectorSearch']);
/** Methods that return another view of the same instance: the view is guarded too. */
const DERIVED_DB_METHODS: ReadonlySet<string | symbol> = new Set(['forTenant', 'actingAs']);

function refuseRawPath(name: string): never {
  throw new ServiceAuthorityError('DENIED', `${name} is not available here: it writes records without naming a collection, so it could write collections owned by AppPort Services`, { reason: 'reserved_collection' });
}

function guardTransactionScope<S extends object>(scope: S): S {
  const guarded: S = new Proxy(scope, {
    get(target, property) {
      const value = Reflect.get(target, property, target);
      if (typeof value !== 'function') return value;
      if (property === 'collection') return (name: string) => { assertApplicationCollection(name); return value.call(target, name); };
      if (property === 'require') return (condition: { collection?: unknown }) => { assertApplicationCollection(String(condition?.collection)); value.call(target, condition); return guarded; };
      // require/fence return the scope; hand back the guarded one so the raw scope never escapes.
      return (...args: unknown[]) => { const result = value.apply(target, args); return result === target ? guarded : result; };
    },
  });
  return guarded;
}

/**
 * A view of a FeltDB instance for code that is not an AppPort service (management extensions): the
 * same instance and the same API, except that every path naming a service-owned collection
 * (`collection`, `acquire`, `search`, `query`, `explain`, `vectorSearch`, `transaction` in both its
 * builder and document forms, and the views `forTenant` / `actingAs` return) refuses it with
 * `DENIED` / `reserved_collection`, and the raw operation paths that name no collection
 * (`applyOperations`, `synchronizeWith`, `executeCapabilityWithFailover`, `deployFlowSpec`,
 * `defineCapability`, `stateContract`) are refused outright. The services and the gateway keep the
 * raw instance, so their writes (evidence included) are unaffected. Not covered: whole-instance
 * observation (`onCommit`, snapshots, `readBasis`) and running what the host's own flow declares
 * (`workflows`, `agents`, `executeCapability`); an extension is trusted code the host installed,
 * and this guard keeps it from writing service state, not from the host's deployment.
 */
export function guardApplicationDb<D extends object>(db: D): D {
  return new Proxy(db, {
    get(target, property) {
      if (UNGUARDED_WRITE_METHODS.has(property)) {
        const value = Reflect.get(target, property, target);
        if (typeof value === 'function') return () => Promise.reject(new ServiceAuthorityError('DENIED', `${String(property)} is not available here: it writes records without naming a collection, so it could write collections owned by AppPort Services`, { reason: 'reserved_collection' }));
        return new Proxy(value as object, { get: (_t, inner) => () => refuseRawPath(`${String(property)}.${String(inner)}`) });
      }
      const value = Reflect.get(target, property, target);
      if (typeof value !== 'function') return value;
      if (NAMED_COLLECTION_METHODS.has(property)) {
        return (name: string, ...rest: unknown[]) => {
          if (property === 'collection') { assertApplicationCollection(name); return value.call(target, name, ...rest); }
          try { assertApplicationCollection(name); } catch (error) { return Promise.reject(error); }
          return value.call(target, name, ...rest);
        };
      }
      if (REQUEST_COLLECTION_METHODS.has(property)) {
        return (request: { collection?: unknown }, ...rest: unknown[]) => {
          try { assertApplicationCollection(String(request?.collection)); } catch (error) { return Promise.reject(error); }
          return value.call(target, request, ...rest);
        };
      }
      if (property === 'transaction') {
        return (build: unknown, ...rest: unknown[]) => {
          if (typeof build === 'function') return value.call(target, (scope: object) => build(guardTransactionScope(scope)), ...rest);
          try {
            for (const operation of (build as { operations?: readonly { collection?: unknown }[] })?.operations ?? []) assertApplicationCollection(String(operation?.collection));
            for (const precondition of (build as { preconditions?: readonly { collection?: unknown }[] })?.preconditions ?? []) assertApplicationCollection(String(precondition?.collection));
          } catch (error) { return Promise.reject(error); }
          return value.call(target, build, ...rest);
        };
      }
      if (DERIVED_DB_METHODS.has(property)) return (...args: unknown[]) => guardApplicationDb(value.apply(target, args) as object);
      return value.bind(target);
    },
  });
}
