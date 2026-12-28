/**
 * The operator's configuration: which connections exist, which resources are registered on them, and what each offers.
 * It is also the grant of reach: the provider subscribes to, polls and sends to exactly the topics and paths named here,
 * and nothing a device says adds to it.
 */
import { SEMANTIC_KEYWORDS } from "@appport/protocol";
import { fromJSONSchema, s, type Infer, type Schema } from "@appport/schema";
import { CAPABILITY_EFFECTS } from "./contract.js";
import { parseIdentifier } from "./identity.js";

const SEGMENT = "^[a-z0-9][a-z0-9._-]{0,99}$";
const NAME = "^[A-Za-z][A-Za-z0-9_]{0,63}$";
const id = () => s.string({ pattern: SEGMENT });
const jsonSchema = () => s.record(s.unknown());
/** Dotted path into a JSON message, e.g. `temp.c`. Default: the property's own name. */
const path = () => s.optional(s.string({ minLength: 1, maxLength: 200 }));

const connection = s.object({
  protocol: s.enum(["mqtt", "http", "homeassistant"] as const),
  url: s.string({ minLength: 1, description: "mqtts://host[:port] or https://host[:port][/base] (Home Assistant: its base URL). Plain mqtt/http only to loopback, or with allowInsecure" }),
  credential: s.optional(s.string({ description: "A credential this provider declares: `username:password` for MQTT, the Authorization header's value for HTTP, an access token of a non-admin user for Home Assistant" })),
  allowInsecure: s.optional(s.boolean("Permit an unencrypted connection to a non-loopback address (a closed plant network)")),
  ca: s.optional(s.string({ description: "PEM certificate authority of a private broker" })),
  /** MQTT. The client id names the durable session: one per deployment, never shared by two running processes. */
  clientId: s.optional(s.string({ pattern: "^[A-Za-z0-9_-]{1,64}$" })),
  sessionExpirySeconds: s.optional(s.integer({ minimum: 60, maximum: 2_592_000 })),
  /** HTTP. */
  pollSeconds: s.optional(s.number({ minimum: 0.05, maximum: 3600 })),
  /** HTTP: the principal ids that may submit events for resources on this connection (the gateway's own service identity). */
  submitters: s.optional(s.array(s.string({ minLength: 1 }))),
  /** Where resources describe themselves: a topic filter (retained messages) or a path. Finding one registers nothing. */
  discovery: s.optional(s.string({ minLength: 1, maxLength: 400 }))
});

const property = s.object({ schema: jsonSchema(), unit: s.optional(s.string({ maxLength: 40 })), path: path() });

const event = s.object({
  description: s.optional(s.string()),
  /** The topic it arrives on. Absent on an HTTP connection, whose events arrive by webhook (`physical.events.submit`). */
  source: s.optional(s.string({ minLength: 1, maxLength: 400 })),
  data: jsonSchema(),
  /** Where the device puts the event's own id and time. Without an id, a delivery repeated after a crash is a new event. */
  idPath: path(),
  atPath: path()
});

const capability = s.object({
  description: s.string({ minLength: 1 }),
  effect: s.enum(CAPABILITY_EFFECTS),
  input: jsonSchema(),
  output: s.optional(jsonSchema()),
  /** Where the command goes: a topic, or a path. */
  target: s.string({ minLength: 1, maxLength: 400 }),
  /** `envelope` (default): the resource gets a command with an id and answers. `input`: it gets the bare input and never answers. */
  format: s.optional(s.enum(["envelope", "input"] as const)),
  timeoutSeconds: s.optional(s.number({ minimum: 0.1, maximum: 120 })),
  /** Permissions needed beside the provider's own, e.g. `plant.pumps.operate`: how one resource is granted and not another. */
  requires: s.optional(s.array(s.string({ minLength: 1 }))),
  /** Whether an AI agent may call it. Default: yes, except an actuation. */
  agents: s.optional(s.boolean())
});

const resource = s.object({
  id: id(),
  type: s.string({ pattern: "^[a-z][a-z0-9-]*(\\.[a-z][a-z0-9-]*)*$" }),
  name: s.string({ minLength: 1, maxLength: 200 }),
  description: s.optional(s.string({ maxLength: 2000 })),
  /** The one tenant that may see it. Without it, only callers that work in no tenant can. */
  tenant: s.optional(s.string({ minLength: 1 })),
  location: s.optional(id()),
  labels: s.optional(s.record(s.string())),
  identifiers: s.optional(s.array(s.string())),
  connection: s.optional(s.string()),
  /** The topic or path its readings come from. */
  state: s.optional(s.string({ minLength: 1, maxLength: 400 })),
  staleAfterSeconds: s.optional(s.number({ minimum: 0.1, maximum: 604_800 })),
  timePath: path(),
  /** Also hand readings to the application as `state.reported` events, at most this often. Without it state is only read. */
  reportEverySeconds: s.optional(s.number({ minimum: 0.1, maximum: 604_800 })),
  properties: s.optional(s.record(property)),
  /** MQTT: the retained topic saying whether it is there (its last will says it is not). */
  availability: s.optional(s.object({ source: s.string({ minLength: 1 }), online: s.string(), offline: s.string() })),
  /** MQTT: the topic it answers commands on. */
  replies: s.optional(s.string({ minLength: 1 })),
  events: s.optional(s.record(event)),
  capabilities: s.optional(s.record(capability))
});

export const physicalConfiguration = s.object({
  connections: s.record(connection),
  resources: s.array(resource, { maxItems: 5000 }),
  /** Events held for the application to take before the provider stops accepting more from the broker. Default 1000. */
  maxUnacknowledged: s.optional(s.integer({ minimum: 1, maximum: 100_000 }))
});
export type PhysicalConfiguration = Infer<typeof physicalConfiguration>;
export type ConnectionConfiguration = Infer<typeof connection>;
export type ResourceConfiguration = Infer<typeof resource>;
export type CapabilityConfiguration = Infer<typeof capability>;
export type EventConfiguration = Infer<typeof event>;

export interface CompiledCapability { readonly config: CapabilityConfiguration; readonly input: Schema<any>; readonly output: Schema<any> | null; readonly agents: boolean; readonly timeoutMs: number; readonly confirms: boolean }
export interface CompiledEvent { readonly config: EventConfiguration; readonly data: Schema<any> }
export interface CompiledProperty { readonly schema: Schema<any>; readonly unit?: string; readonly path: string }
export interface CompiledResource {
  readonly config: ResourceConfiguration;
  readonly properties: ReadonlyMap<string, CompiledProperty>;
  readonly events: ReadonlyMap<string, CompiledEvent>;
  readonly capabilities: ReadonlyMap<string, CompiledCapability>;
}
export interface Compiled { readonly connections: ReadonlyMap<string, ConnectionConfiguration>; readonly resources: ReadonlyMap<string, CompiledResource> }

/** A Home Assistant entity id (`light.kitchen`) or action (`light.turn_on`): one domain, one object id. */
const HA_ID = /^[a-z0-9_]+\.[a-z0-9_]+$/;
/**
 * Keys by which a Home Assistant action chooses what it acts on. Home Assistant accepts them in the action's data beside
 * its target and answers success whatever they name, so an input that could carry one would let a caller choose the
 * entity. The target is always the resource's own entity.
 */
const HA_TARGET_KEYS = ["entity_id", "device_id", "area_id", "floor_id", "label_id"];
/** Settings of other protocols, refused on a Home Assistant connection rather than silently ignored. */
const HA_NOT_APPLICABLE = ["clientId", "sessionExpirySeconds", "pollSeconds", "submitters", "ca"] as const;

const isLoopback = (host: string) => host === "localhost" || host === "[::1]" || /^127\.\d+\.\d+\.\d+$/.test(host);

/** A connection's address, refused unless it is encrypted or the operator said otherwise. Never holds credentials. */
export function connectionUrl(name: string, c: ConnectionConfiguration): URL {
  let url: URL;
  try { url = new URL(c.url); } catch { throw new TypeError(`connections.${name}.url is not a URL`); }
  const [secure, plain] = c.protocol === "mqtt" ? ["mqtts:", "mqtt:"] : ["https:", "http:"];
  if (url.protocol !== secure && url.protocol !== plain) throw new TypeError(`connections.${name}.url must be ${secure}// or ${plain}//`);
  if (url.username || url.password) throw new TypeError(`connections.${name}.url holds a credential: keep it in the host's custody and name it in \`credential\``);
  if (url.protocol === plain && !isLoopback(url.hostname) && !c.allowInsecure) throw new TypeError(`connections.${name}.url is unencrypted: use ${secure}//, or set allowInsecure for a closed network`);
  if (url.search || url.hash) throw new TypeError(`connections.${name}.url takes no query or fragment`);
  return url;
}

const ENFORCED = new Set("$ref $defs additionalProperties allOf anyOf const enum exclusiveMaximum exclusiveMinimum items maxItems maxLength maximum minItems minLength minimum multipleOf not oneOf pattern properties propertyNames required type uniqueItems".split(" "));
/** AppPort's own (`x-appport-unit` and the like) say what a value means, so a client can show "degrees" beside a number. */
const ANNOTATIONS = new Set<string>(["title", "description", "default", "examples", "$comment", "format", "$schema", ...Object.values(SEMANTIC_KEYWORDS)]);

/** A limit written with a keyword AppPort does not check would silently not hold, so it is refused. */
function checkKeywords(where: string, schema: unknown): void {
  if (typeof schema !== "object" || schema === null || Array.isArray(schema)) return;
  for (const [keyword, value] of Object.entries(schema)) {
    if (!ENFORCED.has(keyword) && !ANNOTATIONS.has(keyword)) throw new TypeError(`${where}: JSON Schema keyword "${keyword}" is not enforced by AppPort`);
    if (keyword === "$ref" && !String(value).startsWith("#/$defs/")) throw new TypeError(`${where}: $ref must point into $defs`);
    if (keyword === "properties" || keyword === "$defs") for (const nested of Object.values(value as object)) checkKeywords(where, nested);
    else if (["allOf", "anyOf", "oneOf"].includes(keyword)) for (const nested of value as unknown[]) checkKeywords(where, nested);
    else if (["items", "not", "additionalProperties", "propertyNames"].includes(keyword)) checkKeywords(where, value);
  }
}

function compileSchema(where: string, value: unknown, object: boolean): Schema<any> {
  checkKeywords(where, value);
  if (object && (value as { type?: unknown }).type !== "object") throw new TypeError(`${where} is a JSON Schema of type "object"`);
  try { return fromJSONSchema(value as never) as Schema<any>; } catch (error) { throw new TypeError(`${where} is not a usable JSON Schema: ${(error as Error).message}`); }
}

/** Checks what a schema cannot say, and refuses to start on anything ambiguous. */
export function compile(config: PhysicalConfiguration): Compiled {
  const connections = new Map(Object.entries(config.connections));
  for (const [name, c] of connections) {
    if (!new RegExp(SEGMENT).test(name)) throw new TypeError(`connection name "${name}" must be lowercase letters, digits, dots and dashes`);
    connectionUrl(name, c);
    if (c.protocol === "mqtt" && !c.clientId) throw new TypeError(`connections.${name}.clientId names its durable session at the broker`);
    if (c.protocol === "homeassistant") {
      for (const key of HA_NOT_APPLICABLE) if (c[key] !== undefined) throw new TypeError(`connections.${name}.${key} does not apply to Home Assistant`);
      // Home Assistant counts every refused authentication toward banning the address it came from.
      if (c.credential === undefined) throw new TypeError(`connections.${name} needs a credential: Home Assistant refuses a connection without one, and counts each refusal toward banning this address`);
      if (c.discovery !== undefined) throw new TypeError(`connections.${name}.discovery is not supported for Home Assistant yet`);
    }
  }
  const resources = new Map<string, CompiledResource>();
  const identifiers = new Map<string, string>();
  const topics = new Map<string, string>();
  for (const r of config.resources) {
    const where = `resource ${r.id}`;
    if (resources.has(r.id)) throw new TypeError(`${where} is registered twice`);
    const c = r.connection === undefined ? undefined : connections.get(r.connection);
    if (r.connection !== undefined && !c) throw new TypeError(`${where} is on connection "${r.connection}", which is not configured`);
    if (!c && (r.state || r.availability || r.replies || Object.keys(r.capabilities ?? {}).length || Object.keys(r.events ?? {}).length)) throw new TypeError(`${where} has no connection to report or act through`);
    const address = (what: string, value: string, exclusive: boolean) => {
      if (c!.protocol === "http") {
        if (!/^\/[^?#\s]*$/.test(value) || value.split("/").includes("..")) throw new TypeError(`${where}: ${what} is a path beginning with /`);
        return;
      }
      if (c!.protocol === "homeassistant") {
        if (!HA_ID.test(value)) throw new TypeError(`${where}: ${what} is ${what === "state" ? "a Home Assistant entity id, such as light.kitchen" : "a Home Assistant action, such as light.turn_on"}`);
      } else if (/[+#\0]/.test(value) || value.startsWith("$")) throw new TypeError(`${where}: ${what} is one exact topic, without wildcards`);
      // Two resources on one inbound topic could not be told apart, so one could speak for the other.
      const key = `${r.connection}\0${value}`;
      const owner = topics.get(key);
      if (exclusive && owner) throw new TypeError(`${where}: ${what} "${value}" is already ${owner}`);
      if (exclusive) topics.set(key, `${what} of ${r.id}`);
    };
    const ha = c?.protocol === "homeassistant";
    if (ha) {
      if (!r.state) throw new TypeError(`${where} is on Home Assistant, so state names its entity`);
      if (r.availability) throw new TypeError(`${where}: availability is an MQTT setting; Home Assistant says whether an entity is available`);
      if (Object.keys(r.events ?? {}).length) throw new TypeError(`${where}: events of Home Assistant entities are not supported yet`);
    }
    if (r.state) address("state", r.state, true);
    if (r.availability) { if (c!.protocol !== "mqtt") throw new TypeError(`${where}: availability is an MQTT setting; over HTTP it is whether the resource answers`); address("availability", r.availability.source, true); }
    if (r.replies) { if (c!.protocol !== "mqtt") throw new TypeError(`${where}: replies is an MQTT setting`); address("replies", r.replies, true); }
    const properties = new Map(Object.entries(r.properties ?? {}).map(([name, p]) => {
      if (!new RegExp(NAME).test(name)) throw new TypeError(`${where}: property name "${name}"`);
      return [name, { schema: compileSchema(`${where} property ${name}`, p.schema, false), ...(p.unit ? { unit: p.unit } : {}), path: p.path ?? name }] as const;
    }));
    if (properties.size && !r.state) throw new TypeError(`${where} declares properties but no state to read them from`);
    const events = new Map(Object.entries(r.events ?? {}).map(([name, e]) => {
      if (!/^[a-z][a-z0-9_-]*(\.[a-z][a-z0-9_-]*)*$/.test(name) || /^(availability|invocation|state)\./.test(name)) throw new TypeError(`${where}: event name "${name}"`);
      if (c!.protocol === "mqtt") { if (!e.source) throw new TypeError(`${where} event ${name} needs its topic (source)`); address(`event ${name}`, e.source, true); }
      else if (e.source) throw new TypeError(`${where} event ${name}: over HTTP events arrive by webhook, so it has no source`);
      return [name, { config: e, data: compileSchema(`${where} event ${name}.data`, e.data, true) }] as const;
    }));
    const capabilities = new Map(Object.entries(r.capabilities ?? {}).map(([name, k]) => {
      if (!new RegExp(NAME).test(name)) throw new TypeError(`${where}: capability name "${name}"`);
      address(`capability ${name}`, k.target, false);
      if (ha) {
        const domain = r.state!.split(".")[0];
        // Home Assistant answers success to an action of another domain and does nothing, so such a capability could never work.
        if (k.target.split(".")[0] !== domain) throw new TypeError(`${where} capability ${name}: ${k.target} is not an action of ${domain} entities`);
        if (k.format !== "input") throw new TypeError(`${where} capability ${name}: Home Assistant confirms that it handled an action, not that the device did it, so the capability must say format "input"`);
        if (k.effect === "read") throw new TypeError(`${where} capability ${name}: read capabilities are not supported on Home Assistant yet; its state is read through properties`);
        const named = Object.keys((k.input as { properties?: Record<string, unknown> }).properties ?? {}).find((key) => HA_TARGET_KEYS.includes(key));
        if (named) throw new TypeError(`${where} capability ${name}: input may not carry ${named}; the target is always ${r.state}`);
      }
      const confirms = (k.format ?? "envelope") === "envelope";
      if (confirms && c!.protocol === "mqtt" && !r.replies) throw new TypeError(`${where} capability ${name} is confirmed, so the resource needs a replies topic (or format "input")`);
      if (!confirms && k.effect === "read") throw new TypeError(`${where} capability ${name} reads, so it needs an answer (format "envelope")`);
      if (k.input.additionalProperties !== false) throw new TypeError(`${where} capability ${name}.input must set additionalProperties: false, so nothing undeclared reaches the resource`);
      if (!confirms && k.output) throw new TypeError(`${where} capability ${name} is never answered, so it has no output`);
      return [name, { config: k, input: compileSchema(`${where} capability ${name}.input`, k.input, true), output: k.output ? compileSchema(`${where} capability ${name}.output`, k.output, true) : null, agents: k.agents ?? k.effect !== "actuation", timeoutMs: (k.timeoutSeconds ?? 10) * 1000, confirms }] as const;
    }));
    for (const raw of r.identifiers ?? []) {
      const key = parseIdentifier(raw)?.key;
      if (!key) throw new TypeError(`${where}: "${raw}" is not an identifier`);
      if (identifiers.has(key)) throw new TypeError(`identifier ${key} is on both ${identifiers.get(key)} and ${r.id}`);
      identifiers.set(key, r.id);
    }
    resources.set(r.id, { config: r, properties, events, capabilities });
  }
  for (const [name, c] of connections) if (c.protocol === "mqtt" && c.discovery) {
    // Overlapping subscriptions would deliver a registered resource's message twice.
    for (const [key, owner] of topics) if (key.startsWith(`${name}\0`) && topicMatches(c.discovery, key.slice(name.length + 1))) throw new TypeError(`connections.${name}.discovery overlaps the ${owner}`);
  }
  for (const r of config.resources) if (r.location !== undefined && !resources.has(r.location)) throw new TypeError(`resource ${r.id} is in "${r.location}", which is not registered`);
  return { connections, resources };
}

/** The value at a dotted path of a JSON message, or undefined. Own properties only. */
export function at(value: unknown, dotted: string): unknown {
  let current: unknown = value;
  for (const key of dotted.split(".")) {
    if (typeof current !== "object" || current === null || !Object.hasOwn(current, key)) return undefined;
    current = (current as Record<string, unknown>)[key];
  }
  return current;
}

/** Whether an MQTT topic filter matches a topic. */
export function topicMatches(filter: string, topic: string): boolean {
  const f = filter.split("/");
  const t = topic.split("/");
  for (let i = 0; i < f.length; i++) {
    if (f[i] === "#") return true;
    if (i >= t.length || (f[i] !== "+" && f[i] !== t[i])) return false;
  }
  return f.length === t.length;
}
