/**
 * `@appport/physical`: physical resources as an AppPort provider (`appport.provider/2`).
 *
 * Its capabilities are the same whatever protocol a resource speaks, so an application is written once: moving a
 * resource from an HTTP gateway to MQTT is a change of configuration. How far a command reaches into the world is in the
 * capability's name (`query`, `advise`, `actuate`), so each host authorizes them apart with the permissions it has.
 */
import { AppPortError } from "@appport/protocol";
import { defineProvider, PROVIDER_CONTRACT_V2, providerCapability, type ProviderCallContext, type ProviderDefinition } from "@appport/core";
import { s } from "@appport/schema";
import { physicalConfiguration, type PhysicalConfiguration } from "./config.js";
import { invocationResultSchema, resourceEventSchema, resourceSchema, resourceStateSchema } from "./contract.js";
import { Hub, type Caller } from "./hub.js";

export const PHYSICAL_PROVIDER_VERSION = "0.3.0";

export interface PhysicalRuntime { readonly hub: Hub }

/** Fixed names, mapped by the host to secrets in its custody. A connection names the one it uses. */
export const PHYSICAL_CREDENTIALS = ["connection-1", "connection-2", "connection-3", "connection-4"] as const;

type Context = ProviderCallContext<PhysicalRuntime>;
export const callerOf = (context: Context): Caller => ({
  principal: context.principal ?? context.session?.principal,
  has: (permission) => context.authorization.has(permission),
  requestId: context.requestId,
  signal: context.signal
});
const hub = (context: Context) => context.provider.runtime.hub;

const command = s.object({ resource: s.string({ minLength: 1 }), capability: s.string({ minLength: 1 }), input: s.record(s.unknown()) });
/** For a host that decides per call (AppPort Services): the inputs its policy is told, so it can grant one pump and not another. */
const BY_RESOURCE = { authorizationInputs: ["resource", "capability"] };
export const UNKNOWN_IS_FINAL = "An answer that never came is reported as an unknown outcome and is not sent again: look, or wait for its `invocation.completed` event.";

const acting = (name: "physical.advise" | "physical.actuate", effect: "advisory" | "actuation", description: string) =>
  providerCapability<PhysicalRuntime, any, any>({
    name, version: 1, effect: "consequential",
    description: `${description} The idempotency key names this one act (e.g. a request record's id). ${UNKNOWN_IS_FINAL}`,
    authorization: [name], authority: name, attributes: BY_RESOURCE,
    idempotency: { required: true },
    input: command, output: invocationResultSchema,
    handler: (input: { resource: string; capability: string; input: Record<string, unknown> }, context: Context) => hub(context).invoke(callerOf(context), input, effect, context.idempotencyKey!, context.effect),
    verify: (call, { runtime }) => runtime.hub.verify(call)
  });

export const PHYSICAL_CAPABILITIES = [
  providerCapability<PhysicalRuntime, any, any>({
    name: "physical.resources.list", version: 1, effect: "observation", pagination: "cursor", authorization: ["physical.read"],
    description: "The physical resources registered for the caller's tenant, with their properties, events and capabilities.",
    input: s.object({ type: s.optional(s.string({ description: "A type or its prefix: equipment, equipment.pump" })), location: s.optional(s.string()), label: s.optional(s.string({ description: "key=value" })), cursor: s.optional(s.string()), limit: s.optional(s.integer({ minimum: 1, maximum: 200 })) }),
    output: s.object({ items: s.array(resourceSchema), next: s.optional(s.string()) }),
    handler: (input: any, context: Context) => hub(context).list(callerOf(context), input)
  }),
  providerCapability<PhysicalRuntime, any, any>({
    name: "physical.resources.get", version: 1, effect: "observation", authorization: ["physical.read"], attributes: BY_RESOURCE,
    description: "One registered resource: what it is, and the schemas of what it reports and can do.",
    input: s.object({ resource: s.string({ minLength: 1 }) }), output: resourceSchema,
    handler: (input: { resource: string }, context: Context) => hub(context).get(callerOf(context), input.resource)
  }),
  providerCapability<PhysicalRuntime, any, any>({
    name: "physical.resources.state", version: 1, effect: "observation", authorization: ["physical.read"], attributes: BY_RESOURCE,
    description: "What the resource last reported, when, and whether it is reachable. Observed, not guaranteed current: read `at` and `availability`.",
    input: s.object({ resource: s.string({ minLength: 1 }) }), output: resourceStateSchema,
    handler: (input: { resource: string }, context: Context) => hub(context).state(callerOf(context), input.resource)
  }),
  providerCapability<PhysicalRuntime, any, any>({
    name: "physical.resources.resolve", version: 1, effect: "observation", authorization: ["physical.read"],
    description: "The registered resource a scanned QR code or NFC tag names, among those the caller may see. Scanning proves nothing about the caller.",
    input: s.object({ scanned: s.string({ minLength: 1, maxLength: 500 }) }),
    output: s.object({ identifier: s.nullable(s.string()), resource: s.nullable(resourceSchema) }),
    handler: (input: { scanned: string }, context: Context) => hub(context).resolve(callerOf(context), input.scanned)
  }),
  providerCapability<PhysicalRuntime, any, any>({
    name: "physical.query", version: 1, effect: "observation", authorization: ["physical.query"], attributes: BY_RESOURCE,
    description: "Asks a resource something now, through one of its `read` capabilities. Changes nothing.",
    input: command, output: s.object({ output: s.record(s.unknown()), at: s.string() }),
    handler: (input: any, context: Context) => hub(context).query(callerOf(context), input)
  }),
  acting("physical.advise", "advisory", "Runs an `advisory` capability: it tells people or devices something and changes no process."),
  acting("physical.actuate", "actuation", "Runs an `actuation` capability: it changes physical state."),
  providerCapability<PhysicalRuntime, any, any>({
    name: "physical.events.read", version: 1, effect: "observation", authorization: ["physical.consume"],
    description: "The next events, waiting up to `waitMs` for one. Passing the last cursor back confirms everything up to it is stored, which releases it. For the application's own consumer, not for people or agents.",
    input: s.object({ cursor: s.optional(s.string({ maxLength: 100 })), limit: s.optional(s.integer({ minimum: 1, maximum: 500 })), waitMs: s.optional(s.integer({ minimum: 0, maximum: 25_000 })) }),
    output: s.object({ events: s.array(resourceEventSchema), cursor: s.string(), dropped: s.integer({ description: "Events lost since start because nothing was taking them and their sender could not keep them" }) }),
    handler: (input: any, context: Context) => hub(context).readEvents(callerOf(context), input)
  }),
  providerCapability<PhysicalRuntime, any, any>({
    name: "physical.events.submit", version: 1, effect: "consequential", authorization: ["physical.submit"], authority: "physical.submit", attributes: BY_RESOURCE,
    description: "For a gateway: hands over an event of a resource on its connection. The idempotency key is the event's id. Succeeds once the application has stored it; otherwise send it again with the same key.",
    idempotency: { required: true },
    input: s.object({ resource: s.string({ minLength: 1 }), type: s.string({ minLength: 1 }), data: s.record(s.unknown()) }),
    output: s.object({ event: s.string(), duplicate: s.boolean() }),
    handler: (input: any, context: Context) => hub(context).submit(callerOf(context), input, context.idempotencyKey!, context.effect),
    unverifiable: "The application's own record of the event says whether it was stored; sending it again with the same key is safe."
  }),
  providerCapability<PhysicalRuntime, any, any>({
    name: "physical.discovery.list", version: 1, effect: "observation", authorization: ["physical.monitor"],
    description: "Devices that announced themselves on a connection. What they say is unverified, and finding one registers and permits nothing: an operator adds it to the configuration.",
    input: s.object({}),
    output: s.object({ items: s.array(s.object({ connection: s.string(), source: s.string(), seenAt: s.string(), registered: s.boolean(), id: s.optional(s.string()), type: s.optional(s.string()), name: s.optional(s.string()) })) }),
    handler: (_input: unknown, context: Context) => ({ items: hub(context).candidates(callerOf(context)) })
  }),
  providerCapability<PhysicalRuntime, any, any>({
    name: "physical.health", version: 1, effect: "observation", authorization: ["physical.monitor"],
    description: "Each connection's state and the events waiting to be taken.",
    input: s.object({}),
    output: s.object({
      connections: s.array(s.object({ name: s.string(), protocol: s.string(), up: s.boolean(), since: s.string(), reconnects: s.integer(), detail: s.optional(s.string()) })),
      events: s.object({ waiting: s.integer(), limit: s.integer(), dropped: s.integer() }), refusedMessages: s.integer()
    }),
    handler: (_input: unknown, context: Context) => hub(context).report()
  })
];

export const physical: ProviderDefinition<PhysicalConfiguration, PhysicalRuntime> = defineProvider<PhysicalConfiguration, PhysicalRuntime>({
  id: "physical",
  version: PHYSICAL_PROVIDER_VERSION,
  contract: PROVIDER_CONTRACT_V2,
  description: "Physical resources, their state, events and capabilities, over MQTT 5, HTTP and Home Assistant, with QR and NFC identification.",
  display: { name: "Physical resources", category: "physical", docs: "https://github.com/rkendel1/appport-services/tree/main/providers/physical" },
  configuration: physicalConfiguration,
  credentials: PHYSICAL_CREDENTIALS.map((id) => ({ id, required: false, description: "The credential of a connection that names it: username:password for MQTT, the Authorization header's value for HTTP, a non-admin user's access token for Home Assistant" })),
  capabilities: PHYSICAL_CAPABILITIES,
  async start(context) {
    const credentials = new Map<string, string>();
    for (const [name, c] of Object.entries(context.config.connections)) {
      if (c.credential === undefined) continue;
      if (!(PHYSICAL_CREDENTIALS as readonly string[]).includes(c.credential)) throw new TypeError(`connections.${name}.credential is one of ${PHYSICAL_CREDENTIALS.join(", ")}`);
      const value = await context.credential(c.credential);
      // Connecting without it would try anonymously, and might succeed.
      if (value === null) throw new AppPortError("INTERNAL_ERROR", `connections.${name} uses ${c.credential}, which the host has no value for`);
      credentials.set(c.credential, value);
    }
    const started = new Hub(context.config, credentials, context.log);
    started.start();
    return { runtime: { hub: started }, health: () => started.health(), close: () => started.close() };
  }
});

export default physical;
