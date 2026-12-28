/**
 * A real Home Assistant in Docker, set up as an operator would set up one for the provider: an owner, a user `appport`
 * who is not an administrator with a long-lived token, a label `AppPort` on demo entities (and not on one light), a floor
 * and areas with devices in them, and an outlet whose availability a non-admin can switch.
 *
 * The same setup as `capture.mjs` (which records fixtures), for the live tests. Needs Docker; the image is pulled when
 * missing. Every container and configuration directory it makes is removed by `stop()`.
 */
import { execFileSync, spawnSync } from "node:child_process";
import { mkdtempSync, rmSync, writeFileSync } from "node:fs";
import { createServer } from "node:net";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { setTimeout as sleep } from "node:timers/promises";

export const LABELLED_DOMAINS = ["light", "switch", "fan", "cover", "sensor", "binary_sensor"];

export interface LiveHomeAssistant {
  readonly version: string;
  readonly image: string;
  readonly url: string;
  /** The long-lived token of `appport`, who is not an administrator. */
  readonly token: string;
  readonly labelled: readonly string[];
  readonly unlabelledLight: string;
  /** The outlet whose availability follows `input_boolean.bridge_online`. */
  readonly flakyOutlet: string;
  /** A command as the owner (an administrator), on a connection opened for it. */
  admin(message: Record<string, unknown>): Promise<any>;
  /** A command as `appport`, on a connection opened for it. */
  asAppport(message: Record<string, unknown>): Promise<{ success: boolean; result?: any; error?: { code: string; message: string } }>;
  /** Home Assistant's own log, for what it says about the provider (e.g. refused logins). */
  logs(): string;
  /** Restarts Home Assistant, and resolves once it answers again. */
  restart(): Promise<void>;
  stop(): Promise<void>;
}

const docker = (...args: string[]) => execFileSync("docker", args, { encoding: "utf8", stdio: ["ignore", "pipe", "pipe"] }).trim();

/** Fails with a message rather than a stack when Docker is missing. */
export function requireDocker(): void {
  try { docker("info", "--format", "{{.ServerVersion}}"); } catch {
    throw new Error("The live Home Assistant tests need Docker, and it is not running here. Start Docker, or run the other tests without PHYSICAL_LIVE_HA.");
  }
}

async function freePort(): Promise<number> {
  return new Promise((resolve, reject) => {
    const server = createServer();
    server.listen(0, "127.0.0.1", () => { const { port } = server.address() as { port: number }; server.close(() => resolve(port)); });
    server.on("error", reject);
  });
}

async function until<T>(what: string, check: () => Promise<T | null | undefined | false>, timeoutMs: number): Promise<T> {
  const end = Date.now() + timeoutMs;
  for (;;) {
    try { const value = await check(); if (value) return value; } catch { /* not yet */ }
    if (Date.now() > end) throw new Error(`timed out waiting for ${what}`);
    await sleep(1000);
  }
}

/** The modern template `switch` arrived after 2025.1; before it, the platform form. */
function outletYaml(version: string): string[] {
  const [year, month] = version.split(".").map(Number);
  const legacy = year! < 2025 || (year === 2025 && month! < 2);
  const state = `"{{ is_state('input_boolean.bridge_online', 'on') }}"`;
  return legacy
    ? ["switch:", "  - platform: template", "    switches:", "      flaky_outlet:", "        unique_id: flaky_outlet", "        friendly_name: Flaky outlet", `        value_template: ${state}`, `        availability_template: ${state}`, "        turn_on:", "          - delay: 0", "        turn_off:", "          - delay: 0"]
    : ["template:", "  - switch:", "      - name: Flaky outlet", "        unique_id: flaky_outlet", `        state: ${state}`, `        availability: ${state}`, "        turn_on:", "          - delay: 0", "        turn_off:", "          - delay: 0"];
}

/** One WebSocket connection, request and answer. */
class Client {
  #ws!: WebSocket;
  #next = 1;
  #pending = new Map<number, (frame: any) => void>();
  static async open(port: number, token: string): Promise<Client> {
    const c = new Client();
    c.#ws = new WebSocket(`ws://127.0.0.1:${port}/api/websocket`);
    await new Promise<void>((resolve, reject) => {
      c.#ws.addEventListener("error", () => reject(new Error("websocket error")), { once: true });
      c.#ws.addEventListener("message", (m) => {
        const frame = JSON.parse(String(m.data));
        if (frame.type === "auth_required") c.#ws.send(JSON.stringify({ type: "auth", access_token: token }));
        else if (frame.type === "auth_ok") resolve();
        else if (frame.type === "auth_invalid") reject(new Error("refused"));
        else if (frame.type === "result") { c.#pending.get(frame.id)?.(frame); c.#pending.delete(frame.id); }
      });
    });
    return c;
  }
  call(message: Record<string, unknown>): Promise<any> {
    const id = this.#next++;
    return new Promise((resolve) => { this.#pending.set(id, resolve); this.#ws.send(JSON.stringify({ id, ...message })); });
  }
  close() { this.#ws.close(); }
}

export async function startHomeAssistant(version: string): Promise<LiveHomeAssistant> {
  requireDocker();
  const image = `ghcr.io/home-assistant/home-assistant:${version}`;
  const port = await freePort();
  const base = `http://127.0.0.1:${port}`;
  const clientId = `${base}/`;
  const name = `appport-live-ha-${port}`;
  const config = mkdtempSync(join(tmpdir(), "ha-live-"));
  writeFileSync(join(config, "configuration.yaml"), [
    "default_config:", "demo:",
    "input_boolean:", "  bridge_online:", "    name: Bridge online", "    initial: true",
    ...outletYaml(version),
    "http:", `  server_port: ${port}`,
    "logger:", "  default: warning", ""
  ].join("\n"));

  const stop = async () => {
    try { docker("rm", "-f", name); } catch { /* gone */ }
    // Home Assistant wrote as root.
    try { docker("run", "--rm", "-v", `${config}:/c`, "--entrypoint", "sh", image, "-c", "rm -rf /c/* /c/.[!.]*"); } catch { /* best effort */ }
    rmSync(config, { recursive: true, force: true });
  };

  try {
    docker("run", "-d", "--name", name, "--network", "host", "-e", "TZ=UTC", "-v", `${config}:/config`, image);
    const answering = () => until("Home Assistant to answer", async () => (await fetch(`${base}/api/onboarding`)).ok, 240_000);
    await answering();

    const json = async (path: string, init?: RequestInit) => {
      const response = await fetch(base + path, init);
      if (!response.ok) throw new Error(`${path}: ${response.status} ${(await response.text()).slice(0, 200)}`);
      return response.json() as Promise<any>;
    };
    const post = (path: string, body: unknown) => json(path, { method: "POST", headers: { "content-type": "application/json" }, body: JSON.stringify(body) });
    const token = async (code: string) => (await json("/auth/token", { method: "POST", body: new URLSearchParams({ grant_type: "authorization_code", code, client_id: clientId }) })).access_token as string;

    const ownerPassword = `owner-${crypto.randomUUID()}`;
    const { auth_code } = await post("/api/onboarding/users", { client_id: clientId, name: "Owner", username: "owner", password: ownerPassword, language: "en" });
    let ownerToken = await token(auth_code);
    const owner = await Client.open(port, ownerToken);
    // A long-lived owner token survives the restart the reconnection test performs.
    ownerToken = (await owner.call({ type: "auth/long_lived_access_token", client_name: "live tests", lifespan: 1 })).result;
    const must = async (message: Record<string, unknown>) => {
      const frame = await owner.call(message);
      if (!frame.success) throw new Error(`${String(message.type)}: ${JSON.stringify(frame.error)}`);
      return frame.result;
    };
    await until("demo entities", async () => ((await must({ type: "get_states" })) as any[]).filter((s) => s.entity_id.startsWith("light.")).length >= 3, 120_000);
    await sleep(5000);

    const user = (await must({ type: "config/auth/create", name: "appport", group_ids: ["system-users"], local_only: false })).user;
    const appportPassword = `appport-${crypto.randomUUID()}`;
    await must({ type: "config/auth_provider/homeassistant/create", user_id: user.id, username: "appport", password: appportPassword });
    const label = await must({ type: "config/label_registry/create", name: "AppPort" });
    const registry = await must({ type: "config/entity_registry/list" }) as any[];
    const lights = registry.filter((e) => e.platform === "demo" && e.entity_id.startsWith("light.")).map((e) => e.entity_id as string).sort();
    const unlabelledLight = lights.at(-1)!;
    const flakyOutlet = registry.find((e) => e.platform === "template" && e.unique_id === "flaky_outlet")?.entity_id;
    if (!flakyOutlet) throw new Error("the template outlet did not load");
    const labelled = [...registry.filter((e) => e.platform === "demo" && LABELLED_DOMAINS.includes(e.entity_id.split(".")[0]) && e.entity_id !== unlabelledLight).map((e) => e.entity_id as string), flakyOutlet].sort();
    for (const entity_id of labelled) await must({ type: "config/entity_registry/update", entity_id, labels: [label.label_id] });
    const floor = await must({ type: "config/floor_registry/create", name: "Ground floor", level: 0 });
    const areas = await must({ type: "config/area_registry/list" }) as any[];
    for (const a of areas) await must({ type: "config/area_registry/update", area_id: a.area_id, floor_id: floor.floor_id });
    const devices = new Set((await must({ type: "config/device_registry/list" }) as any[]).map((d) => d.id));
    const placed = new Set<string>();
    for (const [i, entity_id] of labelled.entries()) {
      const device = registry.find((e) => e.entity_id === entity_id)?.device_id;
      if (!device || placed.has(device) || !devices.has(device)) continue;
      await must({ type: "config/device_registry/update", device_id: device, area_id: areas[i % areas.length].area_id });
      placed.add(device);
    }
    owner.close();

    // Sign in as appport, as a person would, and make its long-lived token.
    const flow = await post("/auth/login_flow", { client_id: clientId, handler: ["homeassistant", null], redirect_uri: clientId });
    const done = await post(`/auth/login_flow/${flow.flow_id}`, { client_id: clientId, username: "appport", password: appportPassword });
    const session = await Client.open(port, await token(done.result));
    const appportToken = (await session.call({ type: "auth/long_lived_access_token", client_name: "AppPort", lifespan: 1 })).result as string;
    session.close();

    const once = async (as: string, message: Record<string, unknown>) => {
      const c = await Client.open(port, as);
      try { return await c.call(message); } finally { c.close(); }
    };
    return {
      version, image, url: base, token: appportToken, labelled, unlabelledLight, flakyOutlet,
      admin: async (message) => { const f = await once(ownerToken, message); if (!f.success) throw new Error(`${String(message.type)}: ${JSON.stringify(f.error)}`); return f.result; },
      asAppport: (message) => once(appportToken, message),
      logs: () => { const r = spawnSync("docker", ["logs", name], { encoding: "utf8" }); return `${r.stdout}${r.stderr}`; },
      restart: async () => { docker("restart", name); await answering(); await until("Home Assistant to load", async () => (await once(ownerToken, { type: "get_states" })).result?.some((s: any) => s.entity_id === labelled[0]), 120_000); },
      stop
    };
  } catch (error) {
    try { process.stderr.write(docker("logs", "--tail", "40", name)); } catch { /* none */ }
    await stop();
    throw error;
  }
}
