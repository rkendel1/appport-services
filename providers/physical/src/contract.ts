/**
 * The TypeScript form of `appport.resources/1` (rkendel1/appport `spec/resources-1.md`): what an application sees of a
 * physical resource, whatever protocol reaches it. Nothing here names a protocol's vocabulary; `provenance` says where
 * something came from, for evidence, and an application never has to read it.
 */
import { s, type Infer } from "@appport/schema";

export const RESOURCES_CONTRACT = "appport.resources/1" as const;

/**
 *   connected     the resource said so, or answered, and is reporting as often as it should
 *   degraded      reachable, but its readings are older than its declared `staleAfterSeconds`
 *   disconnected  its connection works and says the resource itself is gone
 *   unavailable   the connection to it (the broker, the gateway) is down: nothing is known about the resource itself
 *   unknown       nothing heard yet, or it has no way to say
 */
export const AVAILABILITY = ["connected", "degraded", "disconnected", "unavailable", "unknown"] as const;
export type Availability = (typeof AVAILABILITY)[number];

/**
 * What doing it means in the world. `read` changes nothing; `advisory` tells people or devices something (a display, a
 * chime) and changes no process; `actuation` changes physical state (moves, heats, opens, locks).
 */
export const CAPABILITY_EFFECTS = ["read", "advisory", "actuation"] as const;
export type CapabilityEffect = (typeof CAPABILITY_EFFECTS)[number];

const json = () => s.record(s.unknown());

export const provenanceSchema = s.object({
  connection: s.string({ description: "The configured connection it came through" }),
  protocol: s.string(),
  source: s.string({ description: "The topic or path it was read from" }),
  id: s.optional(s.enum(["device", "assigned"] as const)),
  time: s.enum(["device", "received"] as const),
  /** The broker's stored last value, delivered on subscribing: how old it is is known only when `time` is `device`. */
  retained: s.optional(s.boolean())
});
export type Provenance = Infer<typeof provenanceSchema>;

export const resourceCapabilitySchema = s.object({
  name: s.string(),
  description: s.string(),
  effect: s.enum(CAPABILITY_EFFECTS),
  agents: s.boolean("Whether an AI agent may call it; false unless the operator says so for an actuation"),
  requires: s.array(s.string()),
  confirms: s.boolean("Whether the resource reports what it did; without it the most that is known is `sent`"),
  input: json(),
  output: s.optional(json())
});
export type ResourceCapability = Infer<typeof resourceCapabilitySchema>;

export const resourceSchema = s.object({
  id: s.string(),
  type: s.string({ description: "Dotted kind, e.g. equipment.pump, space.room, sensor.temperature" }),
  name: s.string(),
  description: s.optional(s.string()),
  tenant: s.optional(s.string()),
  location: s.optional(s.string({ description: "The id of the resource it is in" })),
  labels: s.record(s.string()),
  identifiers: s.array(s.string()),
  properties: s.record(s.object({ unit: s.optional(s.string()), schema: json() })),
  events: s.record(s.object({ description: s.optional(s.string()), data: json() })),
  capabilities: s.array(resourceCapabilitySchema)
});
export type Resource = Infer<typeof resourceSchema>;

export const readingSchema = s.object({
  value: s.unknown(),
  unit: s.optional(s.string()),
  at: s.string(),
  receivedAt: s.string(),
  provenance: provenanceSchema
});
export type Reading = Infer<typeof readingSchema>;

export const resourceStateSchema = s.object({
  resource: s.string(),
  availability: s.enum(AVAILABILITY),
  availabilityAt: s.nullable(s.string()),
  detail: s.optional(s.string()),
  properties: s.record(readingSchema)
});
export type ResourceState = Infer<typeof resourceStateSchema>;

export const resourceEventSchema = s.object({
  id: s.string({ description: "Record it under this id: a delivery repeated after a crash has the same one when the device supplies ids" }),
  resource: s.string(),
  tenant: s.optional(s.string()),
  type: s.string(),
  at: s.string({ description: "When the device says it happened, else when it was received" }),
  receivedAt: s.string(),
  data: json(),
  provenance: provenanceSchema
});
export type ResourceEvent = Infer<typeof resourceEventSchema>;

/**
 *   sent       handed to the broker or gateway; the resource confirms nothing (`confirms: false`)
 *   accepted   the resource took it on; its end arrives later as an `invocation.completed` or `invocation.failed` event
 *   completed  the resource says it did it
 *   failed     the resource says it tried and did not succeed: something may have moved. Not the same as a refusal,
 *              which is an error and means nothing was attempted
 */
export const INVOCATION_STATUS = ["sent", "accepted", "completed", "failed"] as const;
export type InvocationStatus = (typeof INVOCATION_STATUS)[number];

export const invocationResultSchema = s.object({
  invocationId: s.string(),
  resource: s.string(),
  capability: s.string(),
  status: s.enum(INVOCATION_STATUS),
  at: s.string(),
  output: s.optional(json()),
  error: s.optional(s.object({ code: s.string(), message: s.string() }))
});
export type InvocationResult = Infer<typeof invocationResultSchema>;

/** The message a confirming device gets, over any protocol. It must ignore one past `expiresAt`, and act once per `id`. */
export const deviceCommandSchema = s.object({
  id: s.string({ minLength: 1, maxLength: 128 }),
  capability: s.string(),
  input: json(),
  at: s.string(),
  expiresAt: s.string()
});
export type DeviceCommand = Infer<typeof deviceCommandSchema>;

/** What it answers. `rejected`: it did not start. */
export const deviceReplySchema = s.object({
  id: s.string({ minLength: 1, maxLength: 128 }),
  status: s.enum(["accepted", "completed", "failed", "rejected"] as const),
  output: s.optional(json()),
  error: s.optional(s.object({ code: s.string({ maxLength: 80 }), message: s.string({ maxLength: 500 }) }))
});
export type DeviceReply = Infer<typeof deviceReplySchema>;
