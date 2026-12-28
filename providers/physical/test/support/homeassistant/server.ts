/**
 * A stand-in for Home Assistant's WebSocket API, built from the frames a real one sent (`test/fixtures/homeassistant`).
 * It answers what a non-admin user can ask (`auth`, `subscribe_entities`, `call_service`, `get_services`, `ping`) the way
 * those frames show, and lets a test decide everything the real one decides: whether a token is accepted, what an action
 * answers, when a state changes, when the connection drops.
 */
import { readFileSync } from "node:fs";
import type { AddressInfo } from "node:net";
import { WebSocketServer, type WebSocket } from "ws";

export const HA_VERSIONS = ["2025.1.4", "2026.12.4"] as const;
export type HaVersion = (typeof HA_VERSIONS)[number];

export function fixture<T = any>(version: HaVersion, name: string): T {
  return JSON.parse(readFileSync(new URL(`../../../../test/fixtures/homeassistant/${version}/${name}.json`, import.meta.url), "utf8")) as T;
}

/** A full state (`get_states`) in the compressed form `subscribe_entities` sends. */
function compress(state: any): any {
  const lc = Date.parse(state.last_changed) / 1000;
  const lu = Date.parse(state.last_updated) / 1000;
  const c = state.context.parent_id === null && state.context.user_id === null ? state.context.id : state.context;
  return { s: state.state, a: state.attributes, c, lc, ...(lu !== lc ? { lu } : {}) };
}

const READS: Record<string, string> = {
  get_states: "states", "config/label_registry/list": "label-registry", "config/entity_registry/list": "entity-registry", "config/device_registry/list": "device-registry",
  "config/area_registry/list": "area-registry", "config/floor_registry/list": "floor-registry", "frontend/get_translations": "translations-services"
};

/** What a `call_service` gets: a result frame's body, or `close` to drop the connection, or `silent` to never answer. */
export type ActionAnswer = { success: true } | { success: false; error: { code: string; message: string } } | "close" | "silent";

export class FakeHomeAssistant {
  readonly token = `fake-token-${Math.random().toString(36).slice(2)}`;
  readonly version: HaVersion;
  /** Every frame a client sent, in order; the `auth` frame's token is kept so a test can see where it went. */
  readonly received: any[] = [];
  readonly states = new Map<string, any>();
  services: Record<string, unknown>;
  answerAction: (frame: any) => ActionAnswer = () => ({ success: true });
  answerPings = true;
  /**
   * Starting up, as a real Home Assistant is for a second or two after a restart: it already accepts connections and
   * subscriptions, but its integrations have not loaded, so the initial state is empty (recorded: `{"a":{}}`, then each
   * entity as an addition). `finishLoading()` sends the additions.
   */
  loading = false;
  authAttempts = 0;
  connections = 0;
  #server!: WebSocketServer;
  #sockets = new Set<WebSocket>();
  /** Subscriptions by socket: id and the entities asked for. */
  #subscriptions = new Map<WebSocket, { id: number; entities: Set<string> }>();
  #context = 0;

  private constructor(version: HaVersion) {
    this.version = version;
    for (const state of fixture(version, "states").result.result) this.states.set(state.entity_id, compress(state));
    this.services = fixture(version, "services").result.result;
  }

  static async start(version: HaVersion = "2026.12.4"): Promise<FakeHomeAssistant> {
    const ha = new FakeHomeAssistant(version);
    ha.#server = new WebSocketServer({ host: "127.0.0.1", port: 0, path: "/api/websocket" });
    await new Promise<void>((resolve) => ha.#server.once("listening", () => resolve()));
    ha.#server.on("connection", (socket) => ha.#connected(socket));
    return ha;
  }

  get url(): string { return `http://127.0.0.1:${(this.#server.address() as AddressInfo).port}`; }

  #send(socket: WebSocket, frame: unknown): void { if (socket.readyState === socket.OPEN) socket.send(JSON.stringify(frame)); }

  #connected(socket: WebSocket): void {
    this.connections++;
    this.#sockets.add(socket);
    let authenticated = false;
    socket.on("close", () => { this.#sockets.delete(socket); this.#subscriptions.delete(socket); });
    this.#send(socket, { type: "auth_required", ha_version: this.version });
    socket.on("message", (data) => {
      const frame = JSON.parse(String(data));
      this.received.push(frame);
      if (!authenticated) {
        if (frame.type !== "auth") return;
        this.authAttempts++;
        if (frame.access_token !== this.token) { this.#send(socket, { type: "auth_invalid", message: "Invalid access token or password" }); socket.close(); return; }
        authenticated = true;
        this.#send(socket, { type: "auth_ok", ha_version: this.version });
        return;
      }
      this.#command(socket, frame);
    });
  }

  #command(socket: WebSocket, frame: any): void {
    const result = (body: Record<string, unknown>) => this.#send(socket, { id: frame.id, type: "result", ...body });
    switch (frame.type) {
      case "ping":
        if (this.answerPings) this.#send(socket, { id: frame.id, type: "pong" });
        return;
      case "get_services":
        return result({ success: true, result: this.services });
      case "get_states":
      case "config/label_registry/list":
      case "config/entity_registry/list":
      case "config/device_registry/list":
      case "config/area_registry/list":
      case "config/floor_registry/list":
      case "frontend/get_translations":
        // What the snapshot reads, as the recorded Home Assistant answered it.
        return result({ success: true, result: fixture(this.version, READS[frame.type]!).result.result });
      case "subscribe_entities": {
        const entities = new Set<string>(frame.entity_ids ?? [...this.states.keys()]);
        this.#subscriptions.set(socket, { id: frame.id, entities });
        result({ success: true, result: null });
        const a = this.loading ? {} : Object.fromEntries([...this.states].filter(([id]) => entities.has(id)));
        this.#send(socket, { id: frame.id, type: "event", event: { a } });
        return;
      }
      case "call_service": {
        const answer = this.answerAction(frame);
        if (answer === "silent") return;
        if (answer === "close") { socket.terminate(); return; }
        if (!answer.success) return result({ success: false, error: answer.error });
        return result({ success: true, result: { context: { id: `01CTX${String(++this.#context).padStart(21, "0")}`, parent_id: null, user_id: "appport-user" } } });
      }
      default:
        return result({ success: false, error: { code: "unknown_command", message: "Unknown command." } });
    }
  }

  /** Sends a `subscribe_entities` event (`{a}`, `{c}` or `{r}`) to every subscription that covers its entities, and applies it. */
  push(event: { a?: Record<string, any>; c?: Record<string, any>; r?: string[] }): void {
    for (const [id, state] of Object.entries(event.a ?? {})) this.states.set(id, state);
    for (const [id, diff] of Object.entries(event.c ?? {})) {
      const state = this.states.get(id);
      if (!state) continue;
      const add = diff["+"] ?? {};
      Object.assign(state, { ...add, a: { ...state.a, ...add.a } });
      if (add.lc !== undefined) delete state.lu;
    }
    for (const id of event.r ?? []) this.states.delete(id);
    for (const [socket, { id, entities }] of this.#subscriptions) {
      const covers = (ids: string[]) => ids.some((x) => entities.has(x));
      if (covers([...Object.keys(event.a ?? {}), ...Object.keys(event.c ?? {}), ...(event.r ?? [])])) this.#send(socket, { id, type: "event", event });
    }
  }

  /** The integrations have loaded: every entity arrives as an addition, one event each, as recorded. */
  finishLoading(): void {
    this.loading = false;
    for (const [id, state] of this.states) this.push({ a: { [id]: state } });
  }

  /** A change of state now, in the form Home Assistant sends it. */
  change(entity: string, s: string, a: Record<string, unknown> = {}): void {
    this.push({ c: { [entity]: { "+": { s, lc: Date.now() / 1000, c: `01CHG${String(++this.#context).padStart(21, "0")}`, ...(Object.keys(a).length ? { a } : {}) } } } });
  }

  /** Drops every connection, as a restart or a network failure would. */
  drop(): void { for (const socket of this.#sockets) socket.terminate(); }

  actions(): any[] { return this.received.filter((f) => f.type === "call_service"); }

  async close(): Promise<void> {
    this.drop();
    await new Promise<void>((resolve) => this.#server.close(() => resolve()));
  }
}
