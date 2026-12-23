/**
 * Each registered resource's own capabilities and events as AppPort capabilities and events, with their own names,
 * descriptions and schemas.
 *
 * `physical.actuate` takes `{ resource, capability, input }`. An application that knows its plant is written against it
 * once; a client that knows only the manifest is not helped by it: the schema of a gate's `moveTo` is one lookup deeper,
 * so a form, a workflow editor or an AI client's tool list shows an untyped `input`. A typed operation is the same call
 * with the resource and capability already decided: the same hub, permissions, agent rule, idempotency and outcomes.
 *
 * It is opt-in and per capability, because a manifest is public and a large plant has thousands of resources.
 */
import { defineEvent, defineProvider, providerCapability, type AnyEvent, type ProviderCallContext, type ProviderCapability, type ProviderDefinition } from "@appport/core";
import { isValidName, sha256 } from "@appport/protocol";
import { s, type Schema } from "@appport/schema";
import { compile, type CompiledCapability, type CompiledResource, type PhysicalConfiguration } from "./config.js";
import { INVOCATION_STATUS, provenanceSchema, resourceEventSchema, type ResourceEvent } from "./contract.js";
import { callerOf, physical, PHYSICAL_CAPABILITIES, UNKNOWN_IS_FINAL, type PhysicalRuntime } from "./provider.js";

/** What can be projected: one capability or one declared event of one resource. */
export interface Projectable {
  readonly resource: string;
  readonly type: string;
  readonly capability?: string;
  readonly event?: string;
  readonly effect?: "read" | "advisory" | "actuation";
}

export interface TypedPhysicalOptions {
  /**
   * What gets a name of its own. `true` derives the name (`station-1.gate` `moveTo` is `physical.station1.gate.moveto`),
   * a string is the name. Default: everything of every resource that belongs to no tenant.
   */
  readonly select?: (item: Projectable) => boolean | string;
}

export interface TypedPhysical {
  /** `physical` with an operation for each selected capability besides its own. Start and instantiate it as `physical`. */
  readonly provider: ProviderDefinition<PhysicalConfiguration, PhysicalRuntime>;
  /** The events to declare on the application (`createApplication({ events })`): one for each selected event, and the four every resource has. */
  readonly events: readonly AnyEvent[];
  /** The AppPort event a resource's event is published as, or null when it was not selected. Its id is the resource event's own. */
  toEvent(event: ResourceEvent): PublishedEvent | null;
}

/** What to give `application.emit`. `@appport/core` 1.16 and later publish it under `eventId`; an earlier one draws another. */
export interface PublishedEvent {
  readonly name: string;
  readonly version: number;
  readonly payload: ResourceEvent;
  readonly eventId: string;
}

const BUILT_IN = ["state.reported", "availability.changed", "invocation.completed", "invocation.failed"] as const;

/** AppPort names have lowercase letters and digits between dots, so what else an id holds is left out. */
function derived(resource: string, own: string): string {
  return `physical.${resource}.${own}`.toLowerCase().replace(/[^a-z0-9.]/g, "");
}

const EFFECT = {
  read: { capability: "physical.query", effect: "observation", type: "physical.read", description: "Asks the resource; changes nothing" },
  advisory: { capability: "physical.advise", effect: "consequential", type: "physical.advisory", description: "Tells people or devices something; changes no process" },
  actuation: { capability: "physical.actuate", effect: "consequential", type: "physical.actuation", description: "Changes physical state" }
} as const;

/** What each refusal means, in the contract's own terms, so a client need not know this provider to know whether to try again. */
const FAILURES = [
  { code: "physical.UNAVAILABLE", retry: "safe", effect: "none", description: "The resource cannot be reached; nothing was sent" },
  { code: "physical.NOT_DELIVERED", retry: "safe", effect: "none", description: "The resource did not get the command" },
  { code: "physical.REJECTED", retry: "safe", effect: "none", description: "The resource refused the command and did not start" }
] as const;

function operation(name: string, resource: CompiledResource, capability: string, compiled: CompiledCapability): ProviderCapability<PhysicalRuntime> {
  const { config } = resource;
  const { effect, description, requires = [], output } = compiled.config;
  const kind = EFFECT[effect];
  const common = {
    name, version: 1, effect: kind.effect, input: compiled.input,
    authorization: [kind.capability, ...requires], authority: kind.capability,
    integration: { effects: [{ type: kind.type, description: kind.description }], ...(effect === "read" ? {} : { failures: FAILURES.map((f) => ({ ...f })) }) }
  };
  const said = `${config.name}: ${description}.${compiled.agents ? "" : " Not open to AI agents."}`.replace("..", ".");
  const declared: Schema<any> = compiled.output && output ? compiled.output : s.record(s.unknown());
  const of = (input: Record<string, unknown>) => ({ resource: config.id, capability, input });
  type Context = ProviderCallContext<PhysicalRuntime>;
  if (effect === "read") {
    return providerCapability<PhysicalRuntime, any, any>({
      ...common, description: said, output: s.object({ output: declared, at: s.string() }),
      handler: (input: Record<string, unknown>, context: Context) => context.provider.runtime.hub.query(callerOf(context), of(input))
    });
  }
  return providerCapability<PhysicalRuntime, any, any>({
    ...common, description: `${said} ${UNKNOWN_IS_FINAL}`, idempotency: { required: true },
    output: s.object({
      invocationId: s.string(), resource: s.string(), capability: s.string(), status: s.enum(INVOCATION_STATUS), at: s.string(),
      output: s.optional(declared), error: s.optional(s.object({ code: s.string(), message: s.string() }))
    }),
    handler: (input: Record<string, unknown>, context: Context) => context.provider.runtime.hub.invoke(callerOf(context), of(input), effect, context.idempotencyKey!, context.effect),
    verify: (call, { runtime }) => runtime.hub.verify(call)
  });
}

export function typedPhysical(configuration: PhysicalConfiguration, options: TypedPhysicalOptions = {}): TypedPhysical {
  const select = options.select ?? (() => true);
  const taken = new Map<string, string>([...PHYSICAL_CAPABILITIES.map((c) => [c.options.name, "a capability of the provider"] as const), ...BUILT_IN.map((name) => [`physical.${name}`, "an event of every resource"] as const)]);
  const choose = (resource: CompiledResource, item: Pick<Projectable, "capability" | "event" | "effect">, own: string): string | null => {
    const { id, type, tenant } = resource.config;
    // Without a choice, a tenant's resources stay out: a manifest is the same for everyone who reads it.
    if (tenant !== undefined && !options.select) return null;
    const chosen = select({ resource: id, type, ...item });
    if (!chosen) return null;
    if (tenant !== undefined) throw new TypeError(`${id} belongs to a tenant, and a manifest is the same for everyone who reads it: use physical.actuate for it`);
    const name = chosen === true ? derived(id, own) : chosen;
    if (!isValidName(name)) throw new TypeError(`${id} ${own}: "${name}" is not an AppPort name (lowercase letters and digits, each part beginning with a letter); return the name from select`);
    const owner = taken.get(name);
    if (owner) throw new TypeError(`${id} ${own}: the name "${name}" is already ${owner}; return another from select`);
    taken.set(name, `${own} of ${id}`);
    return name;
  };

  const operations: ProviderCapability<PhysicalRuntime>[] = [];
  const events: AnyEvent[] = BUILT_IN.map((type) => defineEvent({
    name: `physical.${type}`, version: 1, authorization: ["physical.read"], payload: resourceEventSchema,
    description: { "state.reported": "A resource reported its readings", "availability.changed": "A resource became reachable, or stopped being", "invocation.completed": "A resource finished something it was asked to do, after the caller had stopped waiting", "invocation.failed": "Something a resource was asked to do did not succeed, after the caller had stopped waiting" }[type]
  }));
  const published = new Map<string, string>(BUILT_IN.map((type) => [type, `physical.${type}`]));

  for (const [id, resource] of compile(configuration).resources) {
    for (const [capability, compiled] of resource.capabilities) {
      const name = choose(resource, { capability, effect: compiled.config.effect }, capability);
      if (name) operations.push(operation(name, resource, capability, compiled));
    }
    for (const [event, compiled] of resource.events) {
      const name = choose(resource, { event }, event);
      if (!name) continue;
      published.set(`${id}\0${event}`, name);
      events.push(defineEvent({
        name, version: 1, authorization: ["physical.read"],
        description: `${resource.config.name}: ${compiled.config.description ?? event}`,
        payload: s.object({ id: s.string(), resource: s.string(), type: s.string(), at: s.string(), receivedAt: s.string(), data: compiled.data, provenance: provenanceSchema })
      }));
    }
  }

  return {
    provider: defineProvider<PhysicalConfiguration, PhysicalRuntime>({ ...physical, capabilities: [...PHYSICAL_CAPABILITIES, ...operations] }),
    events,
    toEvent(event) {
      // Every resource's built-in events have one name, so a tenant's must not be published under it.
      if (event.tenant !== undefined) return null;
      const name = published.get(event.type) ?? published.get(`${event.resource}\0${event.type}`);
      return name === undefined ? null : { name, version: 1, payload: event, eventId: publicId(event.id) };
    }
  };
}

/** A device's own id can hold anything; an event id is short, printable and without spaces. Distinct ids stay distinct. */
function publicId(id: string): string {
  return /^[!-~]{1,200}$/.test(id) ? id : `sha256:${sha256(id)}`;
}

export interface PublishEventsOptions {
  /** One read of `physical.events.read`: e.g. `(input) => physicalClient(invoke).events(input)`, as the application's own consumer. */
  readonly read: (input: { cursor?: string; limit: number; waitMs: number }) => Promise<{ events: ResourceEvent[]; cursor: string }>;
  /** Publishes one event, e.g. `(event) => application.emit(event)`. It must have kept the event when it resolves. */
  readonly emit: (event: PublishedEvent) => Promise<unknown>;
  readonly toEvent: TypedPhysical["toEvent"];
  readonly signal: AbortSignal;
  readonly onError?: (error: unknown) => void;
  readonly retryMs?: number;
}

/**
 * Moves the provider's events to the application's own, until aborted. It is the application's one consumer
 * (`physical.events.read`); any number of others then read the application's events. An event is confirmed to its
 * device's broker only after `emit` resolved for it, so with a durable event log one is not lost by a crash in between;
 * it is published again under the same id instead.
 */
export async function publishPhysicalEvents(options: PublishEventsOptions): Promise<void> {
  const { signal } = options;
  const aborted = new Promise<null>((resolve) => signal.addEventListener("abort", () => resolve(null), { once: true }));
  let cursor: string | undefined;
  while (!signal.aborted) {
    try {
      const reading = options.read({ ...(cursor !== undefined ? { cursor } : {}), limit: 100, waitMs: 20_000 });
      // Nothing is confirmed by a read that is left behind, so what it returns is returned again next time.
      const page = await Promise.race([reading, aborted]);
      if (page === null) { reading.catch(() => undefined); return; }
      for (const event of page.events) {
        const published = options.toEvent(event);
        if (published) await options.emit(published);
      }
      cursor = page.cursor;
    } catch (error) {
      if (signal.aborted) return;
      options.onError?.(error);
      await new Promise<void>((resolve) => {
        const timer = setTimeout(done, options.retryMs ?? 1_000);
        function done() { clearTimeout(timer); signal.removeEventListener("abort", done); resolve(); }
        signal.addEventListener("abort", done, { once: true });
      });
    }
  }
}
