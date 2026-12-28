/**
 * What is the same for every protocol: which resources a caller may see, their current state, the events waiting for the
 * application, and each invocation from command to answer. Memory only. It holds what the world last said, never the
 * application's records: those are the application's, made from the events it takes and the results it gets.
 */
import { createHash, randomUUID } from "node:crypto";
import { AppPortError, type Principal } from "@appport/protocol";
import { effectFailed, outcomeUnknown, type EffectControl, type EffectVerification, type ExternalCallRecord, type ProviderHealth, type ProviderStartContext } from "@appport/core";
import { HomeAssistantAdapter } from "./adapters/homeassistant.js";
import { HttpAdapter } from "./adapters/http.js";
import { MqttAdapter } from "./adapters/mqtt.js";
import { NotSent, parseJson, type Adapter, type Candidate, type Message, type Sink } from "./adapters/adapter.js";
import { at, compile, type Compiled, type CompiledCapability, type CompiledResource, type PhysicalConfiguration } from "./config.js";
import { deviceReplySchema, type Availability, type CapabilityEffect, type DeviceCommand, type DeviceReply, type InvocationResult, type Provenance, type Reading, type Resource, type ResourceEvent, type ResourceState } from "./contract.js";
import { parseIdentifier } from "./identity.js";
import { invocationId } from "./invocation.js";

const REMEMBERED = 5000;
const SUBMIT_WAIT_MS = 10_000;
const CLOCK_SKEW_MS = 5 * 60_000;

export interface Caller {
  readonly principal?: Principal | undefined;
  readonly has: (permission: string) => boolean;
  readonly requestId: string;
  readonly signal: AbortSignal;
}

type Log = ProviderStartContext<unknown>["log"];
type Role = { resource: CompiledResource; role: "state" | "availability" | "replies" } | { resource: CompiledResource; role: "event"; type: string };

interface Live {
  readings: Map<string, Reading>;
  /** What was last said about whether it is there, by it, its last will, or its gateway. */
  online: boolean | undefined;
  detail: string | undefined;
  heardAt: number;
  level: Availability;
  levelAt: string | null;
  reportedAt: number;
}
interface Connection { adapter: Adapter; protocol: string; up: boolean; detail: string | undefined; since: string; reconnects: number; candidates: readonly Candidate[] }
interface Held { seq: number; key: string; event: ResourceEvent; acknowledge: (() => boolean) | undefined; taken: (() => void) | undefined }
interface Invocation { result: InvocationResult | null; rejected: DeviceReply | null; resource: CompiledResource; capability: string; waiting: Set<() => void>; answered: boolean }

export const refusal = (code: ConstructorParameters<typeof AppPortError>[0], message: string, options: { retryable?: boolean; details?: Record<string, string> } = {}) => new AppPortError(code, message, options);

/**
 * The tenant the host resolved for this caller. `tenantId` is the neutral attribute; `feltkitTenant` is FeltKit's. Both
 * are written by the host's authentication, never by the caller.
 */
export function tenantOf(principal: Principal | undefined): string | undefined {
  const a = (principal?.attributes ?? {}) as { tenantId?: unknown; feltkitTenant?: { id?: unknown } };
  if (typeof a.tenantId === "string") return a.tenantId;
  return typeof a.feltkitTenant?.id === "string" ? a.feltkitTenant.id : undefined;
}
const isAgent = (principal: Principal | undefined) => {
  const a = (principal?.attributes ?? {}) as { agent?: unknown; feltkitType?: unknown };
  return a.agent === true || a.feltkitType === "agent";
};

/** Forgets the oldest once full. */
function remember<K, V>(map: Map<K, V>, key: K, value: V): void {
  map.delete(key);
  map.set(key, value);
  if (map.size > REMEMBERED) map.delete(map.keys().next().value!);
}

export class Hub {
  readonly #compiled: Compiled;
  readonly #log: Log;
  readonly #max: number;
  readonly #live = new Map<string, Live>();
  readonly #connections = new Map<string, Connection>();
  readonly #routes = new Map<string, Role>();
  readonly #identifiers = new Map<string, string>();
  readonly #epoch = randomUUID().slice(0, 8);
  #seq = 0;
  #held: Held[] = [];
  /** Events already handed over, so a repeat is recognized. */
  readonly #seen = new Map<string, true>();
  readonly #invocations = new Map<string, Invocation>();
  readonly #arrivals = new Set<() => void>();
  readonly #complaints = new Map<string, number>();
  #dropped = 0;
  #refusedMessages = 0;
  readonly #tick: NodeJS.Timeout;

  constructor(config: PhysicalConfiguration, credentials: ReadonlyMap<string, string>, log: Log) {
    this.#compiled = compile(config);
    this.#log = log;
    this.#max = config.maxUnacknowledged ?? 1000;
    for (const [id, r] of this.#compiled.resources) {
      this.#live.set(id, { readings: new Map(), online: undefined, detail: undefined, heardAt: 0, level: "unknown", levelAt: null, reportedAt: 0 });
      for (const raw of r.config.identifiers ?? []) this.#identifiers.set(parseIdentifier(raw)!.key, id);
      const route = (source: string | undefined, role: Role) => { if (source) this.#routes.set(`${r.config.connection}\0${source}`, role); };
      route(r.config.state, { resource: r, role: "state" });
      route(r.config.availability?.source, { resource: r, role: "availability" });
      route(r.config.replies, { resource: r, role: "replies" });
      for (const [type, e] of r.events) route(e.config.source, { resource: r, role: "event", type });
    }
    for (const [name, c] of this.#compiled.connections) {
      const resources = [...this.#compiled.resources.values()].filter((r) => r.config.connection === name);
      const credential = c.credential === undefined ? null : credentials.get(c.credential) ?? null;
      const options = { name, config: c, credential, resources, sink: this.#sink(name) };
      const adapter = c.protocol === "mqtt" ? new MqttAdapter({ ...options, receiveMaximum: this.#max })
        : c.protocol === "http" ? new HttpAdapter(options)
        : new HomeAssistantAdapter(options);
      this.#connections.set(name, { adapter, protocol: c.protocol, up: false, detail: "connecting", since: new Date().toISOString(), reconnects: -1, candidates: [] });
    }
    this.#tick = setInterval(() => { for (const r of this.#compiled.resources.values()) this.#assess(r); }, 500);
    this.#tick.unref();
  }

  start(): void { for (const c of this.#connections.values()) c.adapter.start(); }

  async close(): Promise<void> {
    clearInterval(this.#tick);
    await Promise.all([...this.#connections.values()].map((c) => c.adapter.close()));
    this.#wake();
  }

  // ── What arrives ──────────────────────────────────────────────────────────────────────────────────────────────

  #sink(name: string): Sink {
    const state = (up: boolean, detail?: string) => {
      const c = this.#connections.get(name)!;
      if (c.up === up && (up || c.detail === detail)) return;
      if (up && !c.up) c.reconnects++;
      if (c.up !== up) c.since = new Date().toISOString();
      c.up = up;
      c.detail = up ? undefined : detail;
      this.#log[up ? "info" : "warn"](`connection=${name} ${up ? `connected reconnects=${c.reconnects}` : `down: ${detail}`}`);
    };
    return {
      connected: () => state(true),
      disconnected: (reason) => state(false, reason),
      message: (message) => this.#message(name, message),
      answered: (source, up, detail) => {
        const route = this.#routes.get(`${name}\0${source}`);
        if (route) this.#saidOnline(route.resource, up, detail);
      },
      candidates: (found) => { this.#connections.get(name)!.candidates = found; },
      log: this.#log
    };
  }

  #message(connection: string, message: Message): void {
    const route = this.#routes.get(`${connection}\0${message.source}`);
    if (!route) { message.acknowledge?.(); return; }
    const { resource } = route;
    if (route.role === "availability") {
      const said = new TextDecoder().decode(message.body);
      const { online, offline } = resource.config.availability!;
      if (said === online || said === offline) this.#saidOnline(resource, said === online);
      else this.#complain(resource, "availability", "is neither its online nor its offline value");
      message.acknowledge?.();
      return;
    }
    const body = parseJson(message.body);
    if (typeof body !== "object" || body === null || Array.isArray(body)) {
      // Acknowledged: sending it again would not make it readable.
      message.acknowledge?.();
      this.#complain(resource, route.role, "is not a JSON object");
      return;
    }
    if (!message.retained) this.#live.get(resource.config.id)!.heardAt = Date.now();
    if (route.role === "state") { this.#readings(resource, body as Record<string, unknown>, message, connection); message.acknowledge?.(); }
    else if (route.role === "event") this.#event(resource, route.type, body as Record<string, unknown>, message, connection);
    else this.#replied(resource, body, message, connection);
    this.#assess(resource);
  }

  #when(resource: CompiledResource, body: unknown, path: string | undefined): { at: string; time: Provenance["time"] } {
    const raw = path === undefined ? undefined : at(body, path);
    const ms = typeof raw === "number" ? (raw < 1e11 ? raw * 1000 : raw) : typeof raw === "string" ? Date.parse(raw) : NaN;
    if (Number.isFinite(ms) && ms > 0 && ms <= Date.now() + CLOCK_SKEW_MS) return { at: new Date(ms).toISOString(), time: "device" };
    if (path !== undefined) this.#complain(resource, "time", `has no usable time at ${path}`);
    return { at: new Date().toISOString(), time: "received" };
  }

  #readings(resource: CompiledResource, body: Record<string, unknown>, message: Message, connection: string): void {
    const live = this.#live.get(resource.config.id)!;
    const when = this.#when(resource, body, resource.config.timePath);
    const receivedAt = new Date().toISOString();
    const provenance: Provenance = { connection, protocol: this.#connections.get(connection)!.protocol, source: message.source, time: when.time, ...(message.retained ? { retained: true } : {}) };
    const changed: Record<string, unknown> = {};
    for (const [name, p] of resource.properties) {
      const value = at(body, p.path);
      if (value === undefined) continue;
      if (!p.schema.validate(value).ok) { this.#complain(resource, name, "is outside its declared schema"); continue; }
      const before = live.readings.get(name);
      if (before && before.provenance.time === "device" && when.time === "device" && before.at > when.at) continue;
      live.readings.set(name, { value, ...(p.unit ? { unit: p.unit } : {}), at: when.at, receivedAt, provenance });
      changed[name] = value;
    }
    const every = resource.config.reportEverySeconds;
    if (every === undefined || message.retained || !Object.keys(changed).length || Date.now() - live.reportedAt < every * 1000) return;
    live.reportedAt = Date.now();
    this.#offer(resource, { id: randomUUID(), type: "state.reported", at: when.at, receivedAt, data: { properties: changed }, provenance: { ...provenance, id: "assigned" } });
  }

  #event(resource: CompiledResource, type: string, data: Record<string, unknown>, message: Message, connection: string): void {
    const declared = resource.events.get(type)!;
    // A value stored on an event's topic is not something happening now.
    if (message.retained) { message.acknowledge?.(); return; }
    if (!declared.data.validate(data).ok) { message.acknowledge?.(); this.#complain(resource, type, "does not match its declared schema"); return; }
    const own = declared.config.idPath === undefined ? undefined : at(data, declared.config.idPath);
    const deviceId = (typeof own === "string" && own.length > 0 && own.length <= 200) || typeof own === "number" ? String(own) : undefined;
    if (declared.config.idPath !== undefined && deviceId === undefined) this.#complain(resource, type, `has no id at ${declared.config.idPath}`);
    const key = deviceId !== undefined ? `${resource.config.id}:${type}:${deviceId}` : createHash("sha256").update(message.source).update("\0").update(message.body).digest("hex");
    if (deviceId !== undefined || message.duplicate) {
      if (this.#repeat(key, message)) return;
    }
    const when = this.#when(resource, data, declared.config.atPath);
    this.#offer(resource, {
      id: deviceId !== undefined ? key : randomUUID(), type, at: when.at, receivedAt: new Date().toISOString(), data,
      provenance: { connection, protocol: this.#connections.get(connection)!.protocol, source: message.source, id: deviceId !== undefined ? "device" : "assigned", time: when.time }
    }, { key, acknowledge: message.acknowledge });
  }

  /** Whether this is an event already held or handed over; if so its new delivery takes the old one's place. */
  #repeat(key: string, message: Pick<Message, "acknowledge">): boolean {
    const held = this.#held.find((h) => h.key === key);
    if (held) {
      const before = held.acknowledge;
      held.acknowledge = message.acknowledge ? () => { before?.(); return message.acknowledge!(); } : before;
      return true;
    }
    if (!this.#seen.has(key)) return false;
    message.acknowledge?.();
    return true;
  }

  #offer(resource: CompiledResource, event: Omit<ResourceEvent, "resource" | "tenant">, delivery: { key?: string; acknowledge?: (() => boolean) | undefined; taken?: () => void } = {}): boolean {
    // Beyond the bound only what the sender still keeps is held; the rest is counted, never silently lost.
    if (this.#held.length >= this.#max && !delivery.acknowledge) {
      if (!delivery.taken) { this.#dropped++; this.#complain(resource, event.type, "was dropped: the application is not taking events"); }
      return false;
    }
    const { tenant } = resource.config;
    this.#held.push({
      seq: ++this.#seq, key: delivery.key ?? event.id, acknowledge: delivery.acknowledge, taken: delivery.taken,
      event: { ...event, resource: resource.config.id, ...(tenant !== undefined ? { tenant } : {}) }
    });
    this.#wake();
    return true;
  }

  #wake(): void { for (const wake of [...this.#arrivals]) wake(); }

  /** Says what is wrong with a message without repeating it, at most once a minute per resource and part. */
  #complain(resource: CompiledResource, part: string, what: string): void {
    this.#refusedMessages++;
    const key = `${resource.config.id} ${part}`;
    if (Date.now() - (this.#complaints.get(key) ?? 0) < 60_000) return;
    remember(this.#complaints, key, Date.now());
    this.#log.warn(`resource=${resource.config.id} ${part} ${what}`);
  }

  // ── Availability ──────────────────────────────────────────────────────────────────────────────────────────────

  #saidOnline(resource: CompiledResource, online: boolean, detail?: string): void {
    const live = this.#live.get(resource.config.id)!;
    live.online = online;
    live.detail = online ? undefined : detail;
    this.#assess(resource);
  }

  /** What can be said of the resource itself, while its connection works. */
  #level(resource: CompiledResource, live: Live): Availability {
    if (live.online === false) return "disconnected";
    const stale = resource.config.staleAfterSeconds;
    if (stale !== undefined && live.heardAt) return Date.now() - live.heardAt > stale * 1000 ? "degraded" : "connected";
    if (live.online) return stale !== undefined && resource.config.state && !live.heardAt ? "degraded" : "connected";
    return "unknown";
  }

  #assess(resource: CompiledResource): void {
    const { connection, id } = resource.config;
    if (connection === undefined || !this.#connections.get(connection)!.up) return;
    const live = this.#live.get(id)!;
    const level = this.#level(resource, live);
    if (level === live.level) return;
    const from = live.level;
    const now = new Date().toISOString();
    live.level = level;
    live.levelAt = now;
    this.#log.info(`resource=${id} availability=${level} was=${from}`);
    if (from !== "unknown") this.#offer(resource, { id: randomUUID(), type: "availability.changed", at: now, receivedAt: now, data: { from, to: level }, provenance: { connection, protocol: this.#connections.get(connection)!.protocol, source: resource.config.availability?.source ?? resource.config.state ?? "", id: "assigned", time: "received" } });
  }

  // ── What a caller sees ────────────────────────────────────────────────────────────────────────────────────────

  /** A resource of another tenant is answered exactly like one that does not exist. */
  #visible(caller: Caller, id: string): CompiledResource {
    const found = this.#compiled.resources.get(id);
    if (!found || found.config.tenant !== tenantOf(caller.principal)) throw refusal("NOT_FOUND", `No resource "${id}"`);
    return found;
  }

  describe(r: CompiledResource): Resource {
    const c = r.config;
    return {
      id: c.id, type: c.type, name: c.name, labels: c.labels ?? {},
      ...(c.description !== undefined ? { description: c.description } : {}),
      ...(c.tenant !== undefined ? { tenant: c.tenant } : {}),
      ...(c.location !== undefined ? { location: c.location } : {}),
      identifiers: (c.identifiers ?? []).map((x) => parseIdentifier(x)!.key),
      properties: Object.fromEntries(Object.entries(c.properties ?? {}).map(([name, p]) => [name, { ...(p.unit ? { unit: p.unit } : {}), schema: p.schema }])),
      events: Object.fromEntries(Object.entries(c.events ?? {}).map(([name, e]) => [name, { ...(e.description ? { description: e.description } : {}), data: e.data }])),
      capabilities: [...r.capabilities].map(([name, k]) => ({ name, description: k.config.description, effect: k.config.effect, agents: k.agents, requires: [...(k.config.requires ?? [])], confirms: k.confirms, input: k.config.input, ...(k.config.output ? { output: k.config.output } : {}) }))
    };
  }

  list(caller: Caller, filter: { type?: string | undefined; location?: string | undefined; label?: string | undefined; cursor?: string | undefined; limit?: number | undefined }): { items: Resource[]; next?: string } {
    const tenant = tenantOf(caller.principal);
    const label = filter.label?.split("=");
    const all = [...this.#compiled.resources.values()]
      .filter(({ config: r }) => r.tenant === tenant
        && (filter.type === undefined || r.type === filter.type || r.type.startsWith(`${filter.type}.`))
        && (filter.location === undefined || r.location === filter.location)
        && (label === undefined || r.labels?.[label[0]!] === label.slice(1).join("=")))
      .sort((a, b) => (a.config.id < b.config.id ? -1 : 1));
    const from = filter.cursor === undefined ? 0 : all.findIndex((r) => r.config.id > filter.cursor!);
    const page = from < 0 ? [] : all.slice(from, from + (filter.limit ?? 50));
    const more = from >= 0 && from + page.length < all.length;
    return { items: page.map((r) => this.describe(r)), ...(more ? { next: page.at(-1)!.config.id } : {}) };
  }

  get(caller: Caller, id: string): Resource { return this.describe(this.#visible(caller, id)); }

  resolve(caller: Caller, scanned: string): { identifier: string | null; resource: Resource | null } {
    const key = parseIdentifier(scanned)?.key ?? null;
    const id = key === null ? undefined : this.#identifiers.get(key);
    const found = id === undefined ? undefined : this.#compiled.resources.get(id);
    return { identifier: key, resource: found && found.config.tenant === tenantOf(caller.principal) ? this.describe(found) : null };
  }

  state(caller: Caller, id: string): ResourceState {
    return this.#state(this.#visible(caller, id));
  }

  #state(r: CompiledResource): ResourceState {
    const live = this.#live.get(r.config.id)!;
    const connection = r.config.connection === undefined ? undefined : this.#connections.get(r.config.connection)!;
    const properties = Object.fromEntries(live.readings);
    if (!connection) return { resource: r.config.id, availability: "unknown", availabilityAt: null, properties };
    if (!connection.up) return { resource: r.config.id, availability: "unavailable", availabilityAt: connection.since, ...(connection.detail ? { detail: connection.detail } : {}), properties };
    this.#assess(r);
    return { resource: r.config.id, availability: live.level, availabilityAt: live.levelAt, ...(live.detail ? { detail: live.detail } : {}), properties };
  }

  // ── Events ────────────────────────────────────────────────────────────────────────────────────────────────────

  /**
   * The events waiting for the application. Reading with the last cursor says those up to it are stored: only then are
   * they acknowledged to the device's broker or gateway, and forgotten here. One consumer per tenant (or one for all).
   */
  async readEvents(caller: Caller, options: { cursor?: string | undefined; limit?: number | undefined; waitMs?: number | undefined }): Promise<{ events: ResourceEvent[]; cursor: string; dropped: number }> {
    const tenant = tenantOf(caller.principal);
    // A caller in a tenant takes that tenant's; the application itself, in none, takes everything, each marked.
    const mine = (h: Held) => tenant === undefined || h.event.tenant === tenant;
    const [epoch, seq] = (options.cursor ?? "").split(".");
    let position = 0;
    // A cursor from before a restart acknowledges nothing here: whatever was not acknowledged then is coming again.
    if (epoch === this.#epoch && /^\d+$/.test(seq ?? "")) {
      position = Number(seq);
      const done = this.#held.filter((h) => h.seq <= position && mine(h));
      if (done.length) {
        const taken = new Set(done);
        this.#held = this.#held.filter((h) => !taken.has(h));
        for (const h of done) { remember(this.#seen, h.key, true); h.acknowledge?.(); h.taken?.(); }
      }
    }
    const take = () => this.#held.filter((h) => h.seq > position && mine(h)).slice(0, options.limit ?? 100);
    let page = take();
    const until = Date.now() + (options.waitMs ?? 0);
    while (!page.length && Date.now() < until && !caller.signal.aborted) {
      await new Promise<void>((resolve) => {
        const done = () => { clearTimeout(timer); caller.signal.removeEventListener("abort", done); this.#arrivals.delete(done); resolve(); };
        const timer = setTimeout(done, until - Date.now());
        caller.signal.addEventListener("abort", done, { once: true });
        this.#arrivals.add(done);
      });
      page = take();
    }
    // Abandoned: nothing was handed over, so nothing may be acknowledged by what comes next.
    if (caller.signal.aborted) throw refusal("CANCELLED", "The read was cancelled");
    return { events: page.map((h) => h.event), cursor: `${this.#epoch}.${page.at(-1)?.seq ?? position}`, dropped: this.#dropped };
  }

  /** An event a gateway hands over. Answered once the application has stored it, so an unanswered one is sent again. */
  async submit(caller: Caller, input: { resource: string; type: string; data: Record<string, unknown> }, id: string, effect: EffectControl): Promise<{ event: string; duplicate: boolean }> {
    const resource = this.#visible(caller, input.resource);
    const connection = resource.config.connection;
    const submitters = connection === undefined ? undefined : this.#compiled.connections.get(connection)!.submitters;
    if (!caller.principal || !submitters?.includes(caller.principal.id)) throw this.#denied(caller, "FORBIDDEN", `${caller.principal?.id ?? "This caller"} does not submit events for ${input.resource}`);
    const declared = resource.events.get(input.type);
    if (!declared) throw refusal("NOT_FOUND", `${input.resource} has no event "${input.type}"`);
    const checked = declared.data.validate(input.data, ["data"]);
    if (!checked.ok) throw refusal("INVALID_INPUT", `The event does not match its schema: ${checked.issues.map((i) => `${i.path.join(".")}: ${i.message}`).join("; ")}`);
    const key = `${input.resource}:${input.type}:${id}`;
    await effect.begin({ resource: input.resource, event: key });
    if (this.#seen.has(key)) return { event: key, duplicate: true };
    const live = this.#live.get(input.resource)!;
    live.heardAt = Date.now();
    const when = this.#when(resource, input.data, declared.config.atPath);
    let held = this.#held.find((h) => h.key === key);
    const duplicate = held !== undefined;
    if (!held) {
      const kept = this.#offer(resource, { id: key, type: input.type, at: when.at, receivedAt: new Date().toISOString(), data: input.data, provenance: { connection: connection!, protocol: "http", source: caller.principal.id, id: "device", time: when.time } }, { key, taken: () => undefined });
      if (!kept) throw effectFailed("RATE_LIMITED", "The application is not taking events; send it again later");
      held = this.#held.at(-1)!;
    }
    const stored = await new Promise<boolean>((resolve) => {
      const before = held!.taken;
      const timer = setTimeout(() => resolve(false), SUBMIT_WAIT_MS);
      held!.taken = () => { clearTimeout(timer); before?.(); resolve(true); };
    });
    if (!stored) throw effectFailed("TIMEOUT", "The application has not stored the event yet; send it again with the same key");
    return { event: key, duplicate };
  }

  // ── Invocations ───────────────────────────────────────────────────────────────────────────────────────────────

  #denied(caller: Caller, code: "FORBIDDEN", message: string): AppPortError {
    this.#log.warn(`denied request=${caller.requestId} principal=${caller.principal?.id ?? "none"}: ${message}`);
    return refusal(code, message);
  }

  /** Everything that can refuse a command, before anything is sent. */
  #admit(caller: Caller, input: { resource: string; capability: string; input: unknown }, effect: CapabilityEffect): { resource: CompiledResource; capability: CompiledCapability; adapter: Adapter } {
    const resource = this.#visible(caller, input.resource);
    const capability = resource.capabilities.get(input.capability);
    if (!capability) throw refusal("NOT_FOUND", `${input.resource} has no capability "${input.capability}"`);
    const own = capability.config.effect;
    if (own !== effect) throw refusal("INVALID_REQUEST", `${input.resource} ${input.capability} is ${own === "read" ? "a read: use physical.query" : own === "advisory" ? "advisory: use physical.advise" : "an actuation: use physical.actuate"}`);
    if (isAgent(caller.principal) && !capability.agents) throw this.#denied(caller, "FORBIDDEN", `${input.resource} ${input.capability} is not open to agents`);
    const missing = (capability.config.requires ?? []).find((permission) => !caller.has(permission));
    if (missing) throw this.#denied(caller, "FORBIDDEN", `${input.resource} ${input.capability} requires ${missing}`);
    const checked = capability.input.validate(input.input, ["input"]);
    if (!checked.ok) throw refusal("INVALID_INPUT", `Invalid input for ${input.capability}: ${checked.issues.map((i) => `${i.path.join(".")}: ${i.message}`).join("; ")}`);
    const { availability, detail } = this.#state(resource);
    if (availability === "disconnected" || availability === "unavailable") throw refusal("physical.UNAVAILABLE", `${input.resource} is ${availability}${detail ? `: ${detail}` : ""}; nothing was sent`, { retryable: true, details: { availability } });
    // The broker has stopped sending until events are taken, so an answer could not arrive either.
    if (this.#held.length >= this.#max) throw refusal("physical.UNAVAILABLE", "The application is not taking events, so an answer could not be received; nothing was sent", { retryable: true });
    return { resource, capability, adapter: this.#connections.get(resource.config.connection!)!.adapter };
  }

  async query(caller: Caller, input: { resource: string; capability: string; input: Record<string, unknown> }): Promise<{ output: Record<string, unknown>; at: string }> {
    const { resource, capability, adapter } = this.#admit(caller, input, "read");
    const id = randomUUID();
    let answer: InvocationResult | DeviceReply;
    try { answer = await this.#run(caller, resource, capability, adapter, input, id); } catch (error) {
      throw refusal("physical.NO_ANSWER", `${input.resource} did not answer: ${(error as Error).message}`, { retryable: true });
    }
    if (answer.status !== "completed" || answer.error) throw refusal("physical.FAILED", `${input.resource} could not answer: ${answer.error?.message ?? answer.status}`, { details: { status: answer.status, ...(answer.error ? { code: answer.error.code } : {}) } });
    return { output: answer.output ?? {}, at: new Date().toISOString() };
  }

  async invoke(caller: Caller, input: { resource: string; capability: string; input: Record<string, unknown> }, effect: "advisory" | "actuation", idempotencyKey: string, control: EffectControl): Promise<InvocationResult> {
    const { resource, capability, adapter } = this.#admit(caller, input, effect);
    const id = invocationId({ principalId: caller.principal?.id ?? "", idempotencyKey, resource: input.resource, capability: input.capability });
    const facts = { invocationId: id, resource: input.resource, capability: input.capability };
    const label = `invocation=${id} request=${caller.requestId} resource=${input.resource} capability=${input.capability}`;
    // The host refuses repeats by key; this holds even for a host whose record of them was lost.
    const earlier = this.#invocations.get(id);
    if (earlier) {
      if (earlier.result) return earlier.result;
      throw outcomeUnknown(`${input.capability} was already sent and its result is not known; it was not sent again`, facts);
    }
    await control.begin(facts);
    this.#log.info(`${label} sending`);
    let answer: InvocationResult | DeviceReply;
    try {
      answer = await this.#run(caller, resource, capability, adapter, input, id);
    } catch (error) {
      const message = (error as Error).message;
      this.#log.warn(`${label} ${error instanceof NotSent ? "not sent" : "unknown"}: ${message}`);
      if (error instanceof NotSent) { this.#invocations.delete(id); throw effectFailed("physical.NOT_DELIVERED", `${input.resource} did not get the command: ${message}`, facts); }
      throw outcomeUnknown(`${input.capability} was sent to ${input.resource} and may have happened: ${message}`, facts);
    }
    this.#log.info(`${label} ${answer.status}`);
    // It did not start, so the same act may be asked for again.
    if (answer.status === "rejected") {
      this.#invocations.delete(id);
      throw effectFailed("physical.REJECTED", `${input.resource} refused ${input.capability}: ${answer.error?.message ?? "no reason given"}`, { ...facts, ...(answer.error ? { deviceCode: answer.error.code } : {}) });
    }
    return answer as InvocationResult;
  }

  async #run(caller: Caller, resource: CompiledResource, capability: CompiledCapability, adapter: Adapter, input: { capability: string; input: Record<string, unknown> }, id: string): Promise<InvocationResult | DeviceReply> {
    const invocation: Invocation = { result: null, rejected: null, resource, capability: input.capability, waiting: new Set(), answered: false };
    remember(this.#invocations, id, invocation);
    const now = Date.now();
    const command: DeviceCommand = { id, capability: input.capability, input: input.input, at: new Date(now).toISOString(), expiresAt: new Date(now + capability.timeoutMs).toISOString() };
    const signal = AbortSignal.any([caller.signal, AbortSignal.timeout(capability.timeoutMs)]);
    const answered = new Promise<void>((resolve) => { invocation.waiting.add(resolve); signal.addEventListener("abort", () => resolve(), { once: true }); });
    const sent = adapter.send(resource, capability, command, signal);
    // An answer can overtake the broker's own confirmation; the answer is the better evidence.
    const reply = await Promise.race([sent, answered.then(() => "answered" as const)]);
    if (reply === null && !capability.confirms) {
      invocation.answered = true;
      return (invocation.result = { invocationId: id, resource: resource.config.id, capability: input.capability, status: "sent", at: new Date().toISOString() });
    }
    if (reply !== null && reply !== "answered") this.#settle(id, invocation, reply);
    else if (reply === null) await answered;
    else sent.catch(() => undefined);
    // From here a later answer is news for the application, which has been told something else.
    invocation.answered = true;
    if (invocation.rejected) return invocation.rejected;
    if (!invocation.result) throw new Error(caller.signal.aborted ? "the caller stopped waiting" : `no answer within ${capability.timeoutMs / 1000}s`);
    return invocation.result;
  }

  #settle(id: string, invocation: Invocation, reply: DeviceReply): void {
    if (reply.status === "rejected") invocation.rejected = reply;
    else {
      const declared = invocation.resource.capabilities.get(invocation.capability)!.output;
      const valid = reply.output === undefined || !declared || declared.validate(reply.output).ok;
      const checked = valid ? reply : { ...reply, output: undefined, error: { code: "INVALID_OUTPUT", message: "What it reported does not match the declared output" } };
      invocation.result = {
        invocationId: id, resource: invocation.resource.config.id, capability: invocation.capability, status: reply.status, at: new Date().toISOString(),
        ...(checked.output !== undefined ? { output: checked.output } : {}), ...(checked.error ? { error: checked.error } : {})
      };
    }
    for (const wake of invocation.waiting) wake();
    invocation.waiting.clear();
  }

  #replied(resource: CompiledResource, body: unknown, message: Message, connection: string): void {
    const checked = deviceReplySchema.validate(body);
    if (message.retained || !checked.ok) { message.acknowledge?.(); if (!checked.ok) this.#complain(resource, "reply", "is not a reply"); return; }
    const reply = checked.value;
    const known = this.#invocations.get(reply.id);
    // Only the resource that was asked may answer.
    if (known && known.resource !== resource) { message.acknowledge?.(); this.#complain(resource, "reply", "answers a command given to another resource"); return; }
    if (known && !known.answered) { this.#settle(reply.id, known, reply); message.acknowledge?.(); return; }
    if (reply.status === "accepted" || (known?.result && known.result.status !== "accepted")) { message.acknowledge?.(); return; }
    // The end of something the application was told was only accepted, or unknown, or that an earlier process sent.
    if (known) this.#settle(reply.id, known, reply);
    const id = `invocation:${reply.id}:${reply.status}`;
    if (this.#repeat(id, message)) return;
    const now = new Date().toISOString();
    this.#log.info(`invocation=${reply.id} resource=${resource.config.id} ${reply.status} (late)`);
    this.#offer(resource, {
      id, type: reply.status === "completed" ? "invocation.completed" : "invocation.failed", at: now, receivedAt: now,
      data: { invocationId: reply.id, status: reply.status, ...(known ? { capability: known.capability } : {}), ...(reply.output !== undefined ? { output: reply.output } : {}), ...(reply.error ? { error: reply.error } : {}) },
      provenance: { connection, protocol: this.#connections.get(connection)!.protocol, source: message.source, id: "device", time: "received" }
    }, { acknowledge: message.acknowledge });
  }

  /** What is known of a recorded call. Never sends anything. */
  verify(call: ExternalCallRecord): EffectVerification {
    const id = (call.detail as { invocationId?: unknown } | undefined)?.invocationId;
    const known = typeof id === "string" ? this.#invocations.get(id) : undefined;
    if (known?.result?.status === "completed") return { outcome: "succeeded", evidence: known.result as never };
    if (known?.rejected) return { outcome: "failed", evidence: { invocationId: id as string, status: "rejected" } };
    if (known?.result) return { outcome: "unknown", reason: `the resource last said "${known.result.status}": someone has to look` };
    return { outcome: "unknown", reason: "the resource has not answered since this process started" };
  }

  // ── Operations ────────────────────────────────────────────────────────────────────────────────────────────────

  /** Resources that announced themselves. Not tenant-scoped, so only for callers in no tenant. */
  candidates(caller: Caller): Array<{ connection: string; source: string; seenAt: string; registered: boolean; id?: string; type?: string; name?: string }> {
    if (tenantOf(caller.principal) !== undefined) throw this.#denied(caller, "FORBIDDEN", "Discovery is for the application's operators, who work in no tenant");
    const text = (value: unknown) => (typeof value === "string" ? value.slice(0, 200) : undefined);
    return [...this.#connections].flatMap(([connection, c]) => c.candidates.map(({ source, seenAt, description: d }) => {
      const [id, type, name] = [text(d.id), text(d.type), text(d.name)];
      return { connection, source, seenAt, registered: id !== undefined && this.#compiled.resources.get(id)?.config.connection === connection, ...(id !== undefined ? { id } : {}), ...(type !== undefined ? { type } : {}), ...(name !== undefined ? { name } : {}) };
    }));
  }

  report() {
    return {
      connections: [...this.#connections].map(([name, c]) => ({ name, protocol: c.protocol, up: c.up, since: c.since, reconnects: Math.max(0, c.reconnects), ...(c.detail ? { detail: c.detail } : {}) })),
      events: { waiting: this.#held.length, limit: this.#max, dropped: this.#dropped },
      refusedMessages: this.#refusedMessages
    };
  }

  health(): ProviderHealth {
    const down = [...this.#connections].filter(([, c]) => !c.up).map(([name, c]) => `${name}: ${c.detail ?? "down"}`);
    if (this.#held.length >= this.#max) down.push("the application is not taking events");
    return down.length ? { state: "degraded", detail: down.join("; ") } : { state: "ready" };
  }
}
