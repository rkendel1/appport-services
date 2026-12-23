/**
 * Typed names for the provider's capabilities, over whatever way a host has of invoking one: `ctx.integrations.invoke`
 * in a FeltKit function, `services.invoke` in AppPort Services, an AppPort client. It adds no authority and no
 * behavior.
 */
import type { InvocationResult, Resource, ResourceEvent, ResourceState } from "./contract.js";

export type Invoke = (capability: string, input: Record<string, unknown>, options?: { idempotencyKey?: string }) => Promise<unknown>;

export interface PhysicalClient {
  list(filter?: { type?: string; location?: string; label?: string; cursor?: string; limit?: number }): Promise<{ items: Resource[]; next?: string }>;
  get(resource: string): Promise<Resource>;
  state(resource: string): Promise<ResourceState>;
  resolve(scanned: string): Promise<{ identifier: string | null; resource: Resource | null }>;
  query(resource: string, capability: string, input?: Record<string, unknown>): Promise<{ output: Record<string, unknown>; at: string }>;
  /** `idempotencyKey` names this one act, e.g. the id of the request the application stored. */
  advise(resource: string, capability: string, input: Record<string, unknown>, idempotencyKey: string): Promise<InvocationResult>;
  actuate(resource: string, capability: string, input: Record<string, unknown>, idempotencyKey: string): Promise<InvocationResult>;
  /** Pass back the last `cursor` only once its events are stored. */
  events(options?: { cursor?: string; limit?: number; waitMs?: number }): Promise<{ events: ResourceEvent[]; cursor: string; dropped: number }>;
}

export function physicalClient(invoke: Invoke): PhysicalClient {
  const ask = <T>(name: string, input: object, idempotencyKey?: string) => invoke(`physical.${name}`, input as Record<string, unknown>, idempotencyKey === undefined ? undefined : { idempotencyKey }) as Promise<T>;
  return {
    list: (filter = {}) => ask("resources.list", filter),
    get: (resource) => ask("resources.get", { resource }),
    state: (resource) => ask("resources.state", { resource }),
    resolve: (scanned) => ask("resources.resolve", { scanned }),
    query: (resource, capability, input = {}) => ask("query", { resource, capability, input }),
    advise: (resource, capability, input, key) => ask("advise", { resource, capability, input }, key),
    actuate: (resource, capability, input, key) => ask("actuate", { resource, capability, input }, key),
    events: (options = {}) => ask("events.read", options)
  };
}
