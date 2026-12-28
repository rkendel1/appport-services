/**
 * Home Assistant over its WebSocket API, as a user who is not an administrator. Every command used here is open to such
 * a user, and has been since at least 2025.1: `auth`, `subscribe_entities`, `call_service`, `get_services`, `ping`.
 *
 * What Home Assistant says, and what it does not (frames in `test/fixtures/homeassistant`):
 *
 *   - An action's success means its handler returned. It is also the answer for an entity that does not exist, an action
 *     of another domain, and an `entity_id` slipped into the action's data. So the target is always the resource's own
 *     entity, configuration refuses the rest, a command for an entity Home Assistant does not currently report is not
 *     sent, and success is reported as `sent`: never as the device having done it.
 *   - Refusals before anything runs are `not_found`, `invalid_format` and `service_validation_error`: nothing was sent.
 *     Any other failure may have reached the device, and is unknown.
 *   - The action runs as long as it runs: Home Assistant has no timeout and no idempotency, and cannot be told which call
 *     a command is. A command that gets no answer is unknown, and is never sent again by this adapter.
 *   - State changes are pushed to a subscriber that is connected; nothing is replayed after a disconnection. After a
 *     reconnection the current state of what changed is reported, and the gap is said in the log.
 *   - A refused credential counts toward Home Assistant banning this address, so it is not tried again until restart.
 *
 * The access token is sent in the `auth` message and nowhere else: not in logs, errors, details or provenance.
 */
import { connectionUrl, type CompiledCapability, type CompiledResource, type ConnectionConfiguration } from "../config.js";
import type { DeviceCommand } from "../contract.js";
import { NotSent, type Adapter, type Sink } from "./adapter.js";

export const HOME_ASSISTANT_TIMING = { authWithinMs: 10_000, pingEveryMs: 30_000, pongWithinMs: 10_000, firstBackoffMs: 1_000, maxBackoffMs: 60_000 };
/** Answers that mean Home Assistant refused the action before running anything. */
const REFUSED_BEFORE_RUNNING = new Set(["not_found", "invalid_format", "service_validation_error"]);
const NUMBER = /^-?\d+(\.\d+)?([eE][-+]?\d+)?$/;

export interface HomeAssistantOptions {
  readonly name: string;
  readonly config: ConnectionConfiguration;
  /** An access token of a user who is not an administrator. */
  readonly credential: string | null;
  readonly resources: readonly CompiledResource[];
  readonly sink: Sink;
  /** For tests: shorter waits than Home Assistant needs. */
  readonly timing?: Partial<typeof HOME_ASSISTANT_TIMING>;
}

interface Context { id?: string; parent_id?: string | null; user_id?: string | null }
/** An entity's state as Home Assistant last described it, the compressed form merged. */
interface Entity { s: string; a: Record<string, unknown>; lc: number; lu: number; c: Context }
/** The compressed form: `lu` is left out when it equals `lc`, and `c` is a bare id when that is all the context holds. */
interface Compressed { s: string; a?: Record<string, unknown>; lc: number; lu?: number; c?: string | Context }
interface Diff { "+"?: Partial<Compressed>; "-"?: { a?: string[] } }
interface Frame { id?: number; type: string; success?: boolean; result?: unknown; error?: { code?: string; message?: string }; event?: { a?: Record<string, Compressed>; c?: Record<string, Diff>; r?: string[] }; ha_version?: string; message?: string }
interface Pending { resolve: (frame: Frame) => void; reject: (error: Error) => void }

const context = (before: Context, said: string | Context | undefined): Context =>
  said === undefined ? before : typeof said === "string" ? { ...before, id: said } : { ...before, ...said };

/** What a failure says, without anything Home Assistant might have echoed at length. */
const said = (error: Frame["error"]) => `${error?.code ?? "error"}: ${(error?.message ?? "no message").slice(0, 200)}`;

export class HomeAssistantAdapter implements Adapter {
  readonly #o: HomeAssistantOptions;
  readonly #t: typeof HOME_ASSISTANT_TIMING;
  readonly #url: string;
  /** The entities this connection may report and act on: those configured, and nothing Home Assistant adds. */
  readonly #entities: ReadonlySet<string>;
  readonly #states = new Map<string, Entity>();
  /** The `lu` last reported per entity, across reconnections, so a reconnection reports only what changed. */
  readonly #reported = new Map<string, number>();
  readonly #pending = new Map<number, Pending>();
  #socket: WebSocket | null = null;
  #ready = false;
  #closed = false;
  #refused = false;
  #attempts = 0;
  #next = 1;
  #subscription: number | undefined;
  #initial = false;
  #connectedBefore = false;
  #downSince: string | undefined;
  #version: string | undefined;
  #retry: NodeJS.Timeout | undefined;
  #awaitingInitial: NodeJS.Timeout | undefined;
  #ping: NodeJS.Timeout | undefined;

  constructor(options: HomeAssistantOptions) {
    this.#o = options;
    this.#t = { ...HOME_ASSISTANT_TIMING, ...options.timing };
    const base = connectionUrl(options.name, options.config);
    const path = base.pathname.replace(/\/+$/, "");
    this.#url = `${base.protocol === "https:" ? "wss:" : "ws:"}//${base.host}${path}/api/websocket`;
    this.#entities = new Set(options.resources.map((r) => r.config.state!));
  }

  start(): void { this.#open(); }

  // ── Connection ────────────────────────────────────────────────────────────────────────────────────────────────

  #open(): void {
    if (this.#closed || this.#refused) return;
    const socket = new WebSocket(this.#url);
    this.#socket = socket;
    let reason = "the connection closed";
    const authTimer = setTimeout(() => { reason = "Home Assistant did not complete authentication"; socket.close(); }, this.#t.authWithinMs);
    socket.addEventListener("message", (message) => {
      if (this.#socket !== socket) return;
      let parsed: unknown;
      try { parsed = JSON.parse(String(message.data)); } catch { return; }
      for (const frame of (Array.isArray(parsed) ? parsed : [parsed]) as Frame[]) {
        const refused = this.#received(socket, frame, () => clearTimeout(authTimer));
        if (refused) { reason = refused; socket.close(); }
      }
    });
    socket.addEventListener("error", () => { reason = "the connection failed"; });
    socket.addEventListener("close", () => {
      clearTimeout(authTimer);
      if (this.#socket === socket) this.#down(reason);
    });
  }

  /** Handles one frame. Returns why to close the connection, if it must be. */
  #received(socket: WebSocket, frame: Frame, authenticated: () => void): string | undefined {
    switch (frame.type) {
      case "auth_required":
        socket.send(JSON.stringify({ type: "auth", access_token: this.#o.credential ?? "" }));
        return undefined;
      case "auth_invalid":
        authenticated();
        this.#refused = true;
        return "Home Assistant refused this credential; it is not tried again until the provider restarts";
      case "auth_ok":
        authenticated();
        this.#authenticated(socket, frame.ha_version);
        return undefined;
      case "result":
      case "pong": {
        const pending = frame.id === undefined ? undefined : this.#pending.get(frame.id);
        if (pending) { this.#pending.delete(frame.id!); pending.resolve(frame); }
        return undefined;
      }
      case "event":
        if (frame.id === this.#subscription && frame.event) this.#changed(frame.event);
        return undefined;
      default:
        return undefined;
    }
  }

  #authenticated(socket: WebSocket, version: string | undefined): void {
    this.#ready = true;
    this.#attempts = 0;
    if (version !== this.#version) this.#o.sink.log.info(`connection=${this.#o.name} Home Assistant ${version ?? "of unknown version"}`);
    this.#version = version;
    if (this.#connectedBefore && this.#downSince) {
      this.#o.sink.log.warn(`connection=${this.#o.name} gap from ${this.#downSince} to ${new Date().toISOString()}: changes in between are not known, only the current state of what changed`);
    }
    this.#downSince = undefined;
    this.#states.clear();
    this.#initial = true;
    const id = this.#next++;
    this.#subscription = id;
    this.#pending.set(id, {
      resolve: (frame) => {
        if (frame.success || this.#socket !== socket) return;
        this.#down(`Home Assistant refused the subscription (${said(frame.error)})`);
        socket.close();
      },
      reject: () => undefined
    });
    socket.send(JSON.stringify({ id, type: "subscribe_entities", entity_ids: [...this.#entities] }));
    void this.#call({ type: "get_services" }).then((frame) => this.#check(frame)).catch(() => undefined);
    this.#ping = setInterval(() => this.#keepalive(socket), this.#t.pingEveryMs);
    this.#ping.unref();
    this.#connectedBefore = true;
    // Up once Home Assistant has said what it has: until then nothing is known of any entity on this connection.
    this.#awaitingInitial = setTimeout(() => { if (this.#socket === socket && this.#initial) { this.#down("Home Assistant did not send the state of the entities"); socket.close(); } }, this.#t.authWithinMs);
  }

  #keepalive(socket: WebSocket): void {
    if (this.#socket !== socket || !this.#ready) return;
    const timer = setTimeout(() => { if (this.#socket === socket) { this.#down("Home Assistant did not answer a ping"); socket.close(); } }, this.#t.pongWithinMs);
    void this.#call({ type: "ping" }).then(() => clearTimeout(timer), () => clearTimeout(timer));
  }

  #down(reason: string): void {
    if (this.#socket === null) return;
    this.#socket = null;
    this.#ready = false;
    this.#subscription = undefined;
    clearInterval(this.#ping);
    clearTimeout(this.#awaitingInitial);
    this.#downSince ??= new Date().toISOString();
    // Whatever was in flight was sent, and nobody can say now whether it ran.
    for (const pending of this.#pending.values()) pending.reject(new Error("the connection to Home Assistant was lost"));
    this.#pending.clear();
    this.#o.sink.disconnected(reason);
    if (this.#closed || this.#refused) return;
    const wait = Math.min(this.#t.maxBackoffMs, this.#t.firstBackoffMs * 2 ** this.#attempts++);
    this.#retry = setTimeout(() => this.#open(), wait / 2 + Math.random() * wait / 2);
    this.#retry.unref();
  }

  /** Sends a command and resolves with its answer. Rejects if the connection is lost first. */
  #call(message: Record<string, unknown>): Promise<Frame> {
    const socket = this.#socket;
    if (!socket || !this.#ready || socket.readyState !== WebSocket.OPEN) return Promise.reject(new NotSent("not connected to Home Assistant"));
    const id = this.#next++;
    const answer = new Promise<Frame>((resolve, reject) => this.#pending.set(id, { resolve, reject }));
    socket.send(JSON.stringify({ id, ...message }));
    return answer;
  }

  /** Says at start which configured capabilities Home Assistant no longer offers as configured (it renames fields between releases). */
  #check(frame: Frame): void {
    if (!frame.success || typeof frame.result !== "object" || frame.result === null) return;
    const services = frame.result as Record<string, Record<string, { fields?: Record<string, { fields?: Record<string, unknown> }> }>>;
    const problems: string[] = [];
    for (const r of this.#o.resources) for (const [name, k] of r.capabilities) {
      const [domain, service] = k.config.target.split(".") as [string, string];
      const described = services[domain]?.[service];
      if (!described) { problems.push(`${r.config.id} ${name}: Home Assistant has no action ${k.config.target}`); continue; }
      const fields = new Set<string>();
      for (const [field, d] of Object.entries(described.fields ?? {})) {
        // A section groups fields under its own name.
        if (d && typeof d === "object" && "fields" in d && d.fields) for (const nested of Object.keys(d.fields)) fields.add(nested);
        else fields.add(field);
      }
      const unknown = Object.keys((k.config.input as { properties?: Record<string, unknown> }).properties ?? {}).filter((f) => !fields.has(f));
      if (unknown.length) problems.push(`${r.config.id} ${name}: ${k.config.target} has no field ${unknown.join(", ")}`);
    }
    if (problems.length) this.#o.sink.log.warn(`connection=${this.#o.name} configured for what Home Assistant ${this.#version ?? ""} does not offer; such a call will be refused. Re-run the snapshot. ${problems.join("; ")}`);
  }

  // ── State ─────────────────────────────────────────────────────────────────────────────────────────────────────

  #changed(event: NonNullable<Frame["event"]>): void {
    // The first event of a subscription is the state of everything at that moment, not something that happened now.
    const initial = this.#initial;
    this.#initial = false;
    if (initial) clearTimeout(this.#awaitingInitial);
    for (const [id, c] of Object.entries(event.a ?? {})) {
      if (!this.#entities.has(id)) continue;
      const entity: Entity = { s: c.s, a: c.a ?? {}, lc: c.lc, lu: c.lu ?? c.lc, c: context({}, c.c) };
      this.#states.set(id, entity);
      const before = this.#reported.get(id);
      // State first seen, or seen again unchanged, is state; a change while disconnected is news.
      this.#report(id, entity, before === undefined || before === entity.lu);
    }
    if (initial) {
      // While Home Assistant starts, it answers before its integrations have loaded: their entities come later, as
      // additions. Until one comes, the entity is not there, whatever was last known of it.
      for (const id of this.#entities) if (!this.#states.has(id)) this.#o.sink.answered(id, false, "Home Assistant does not report it now");
      this.#o.sink.connected();
    }
    for (const [id, diff] of Object.entries(event.c ?? {})) {
      const entity = this.#entities.has(id) ? this.#states.get(id) : undefined;
      if (!entity) continue;
      const add = diff["+"] ?? {};
      if (add.s !== undefined) entity.s = add.s;
      // A changed state comes with `lc` alone: it was also updated then.
      if (add.lc !== undefined) { entity.lc = add.lc; entity.lu = add.lc; }
      if (add.lu !== undefined) entity.lu = add.lu;
      if (add.c !== undefined) entity.c = context(entity.c, add.c);
      if (add.a) entity.a = { ...entity.a, ...add.a };
      for (const key of diff["-"]?.a ?? []) delete entity.a[key];
      this.#report(id, entity, false);
    }
    for (const id of event.r ?? []) {
      if (!this.#entities.has(id)) continue;
      this.#states.delete(id);
      this.#o.sink.answered(id, false, "removed from Home Assistant");
    }
  }

  #report(id: string, entity: Entity, retained: boolean): void {
    if (entity.s === "unavailable") { this.#o.sink.answered(id, false, "Home Assistant reports it unavailable"); return; }
    this.#o.sink.answered(id, true);
    // Home Assistant has the entity and no value for it: a reading of "unknown" would claim one.
    if (entity.s === "unknown") return;
    const value = NUMBER.test(entity.s) ? Number(entity.s) : undefined;
    const body = { state: entity.s, ...(value !== undefined && Number.isFinite(value) ? { value } : {}), attributes: entity.a, lc: entity.lc, lu: entity.lu, context: entity.c };
    this.#reported.set(id, entity.lu);
    this.#o.sink.message({ source: id, body: new TextEncoder().encode(JSON.stringify(body)), retained });
  }

  // ── Commands ──────────────────────────────────────────────────────────────────────────────────────────────────

  async send(resource: CompiledResource, capability: CompiledCapability, command: DeviceCommand, signal: AbortSignal): Promise<null> {
    const entity = resource.config.state!;
    const [domain, service] = capability.config.target.split(".");
    if (signal.aborted) throw new NotSent("the caller stopped waiting before it was sent");
    // Home Assistant would answer success for an entity it does not have, and do nothing.
    if (this.#ready && !this.#states.has(entity)) {
      throw this.#initial ? new NotSent(`Home Assistant has not reported ${entity} yet since connecting`) : new NotSent(`Home Assistant does not currently report ${entity}`, false);
    }
    const answer = this.#call({ type: "call_service", domain, service, target: { entity_id: entity }, service_data: command.input });
    let stop: () => void = () => undefined;
    const stopped = new Promise<never>((_, reject) => {
      stop = () => reject(new Error(`no answer from Home Assistant within the capability's timeout`));
      signal.addEventListener("abort", stop, { once: true });
    });
    let frame: Frame;
    try {
      frame = await Promise.race([answer, stopped]);
    } finally {
      signal.removeEventListener("abort", stop);
      stopped.catch(() => undefined);
      // The caller has been told the outcome is unknown; what Home Assistant says later is only logged.
      if (signal.aborted) answer.then((late) => this.#o.sink.log.info(`connection=${this.#o.name} ${entity} ${capability.config.target} answered after the caller stopped waiting: ${late.success ? "success" : said(late.error)}`), () => undefined);
      else answer.catch(() => undefined);
    }
    if (frame.success) return null;
    if (REFUSED_BEFORE_RUNNING.has(frame.error?.code ?? "")) throw new NotSent(`Home Assistant refused it: ${said(frame.error)}`, false);
    throw new Error(`Home Assistant: ${said(frame.error)}`);
  }

  async close(): Promise<void> {
    this.#closed = true;
    clearTimeout(this.#retry);
    clearTimeout(this.#awaitingInitial);
    clearInterval(this.#ping);
    const socket = this.#socket;
    if (!socket) return;
    const closed = new Promise<void>((resolve) => socket.addEventListener("close", () => resolve(), { once: true }));
    socket.close(1000);
    await Promise.race([closed, new Promise((resolve) => setTimeout(resolve, 1000).unref())]);
  }
}
