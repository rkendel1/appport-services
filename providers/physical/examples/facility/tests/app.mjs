/** Facility Operations as its own process, on FeltKit or as an AppBoundry guest, called as its client calls it. */
import { spawn } from "node:child_process";
import { cpSync, existsSync, mkdtempSync, rmSync, symlinkSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { dirname, join, resolve } from "node:path";
import { fileURLToPath } from "node:url";
import { createClient } from "@feltdb/feltkit/client";
import { freePort } from "../../../dist/test/support/broker.js";

export const example = resolve(dirname(fileURLToPath(import.meta.url)), "..");
const feltkit = join(example, "node_modules/@feltdb/feltkit/bin/feltkit.js");
const appboundry = join(example, "node_modules/@appport/appboundry/dist/bin.js");

export async function eventually(read, what, ms = 15_000) {
  const end = Date.now() + ms;
  for (let last; ; await new Promise((r) => setTimeout(r, 50))) {
    try { const value = await read(); if (value) return value; } catch (error) { last = error; }
    if (Date.now() > end) throw new Error(`still waiting for ${typeof what === "function" ? what() : what}`, { cause: last });
  }
}

/** The artifact `npm test` builds first: one, for every test file. */
export async function artifact() {
  const built = join(example, "facility.app");
  if (!existsSync(built)) throw new Error("Build it first: npm run build:appboundry");
  return built;
}

export class App {
  output = "";
  #child = null;
  constructor(host, bindings, env) { this.host = host; this.bindings = bindings; this.env = env; this.dir = mkdtempSync(join(tmpdir(), "facility-")); }
  /** `host`: "feltkit" (its development server) or "appboundry" (the published host, running the artifact). Each has state of its own. */
  static async start(host, bindings, env = {}) {
    const app = new App(host, bindings, env);
    try {
      if (host === "feltkit") {
        cpSync(example, app.dir, { recursive: true, filter: (from) => !/node_modules|\.feltkit$|\.app$|\/(tests|dist)$/.test(from.slice(example.length)) });
        symlinkSync(join(example, "node_modules"), join(app.dir, "node_modules"));
      } else app.artifact = await artifact();
      app.bind(bindings);
      app.port = await freePort();
      app.url = `http://127.0.0.1:${app.port}`;
      await app.up();
      return app;
    } catch (error) { await app.stop(); throw error; }
  }
  bind(bindings) { writeFileSync(join(this.dir, "bindings.json"), JSON.stringify({ bindings }), { mode: 0o600 }); }
  async up() {
    const args = this.host === "feltkit" ? [feltkit, "dev", "--port", String(this.port)]
      : [appboundry, "run", this.artifact, "--state", join(this.dir, "state"), "--port", String(this.port), "--capabilities", join(this.dir, "bindings.json"), "--settings", this.#settings()];
    const child = this.#child = spawn(process.execPath, args, { cwd: this.dir, env: { ...process.env, NO_PROXY: "127.0.0.1,localhost", no_proxy: "127.0.0.1,localhost", FELTKIT_TELEMETRY: "0", FELTKIT_CAPABILITY_BINDINGS: join(this.dir, "bindings.json"), ...this.env }, stdio: ["ignore", "pipe", "pipe"] });
    for (const stream of [child.stdout, child.stderr]) stream.on("data", (chunk) => { this.output += chunk; });
    await eventually(async () => {
      if (child.exitCode !== null) throw new Error(this.output);
      return this.host === "feltkit" ? (await fetch(`${this.url}/_feltkit/health`)).ok : this.as("vera");
    }, () => `the application\n${this.output}`, 40_000);
  }
  #settings() { const file = join(this.dir, "settings.json"); writeFileSync(file, JSON.stringify(Object.fromEntries(Object.entries(this.env).filter(([k]) => k.startsWith("FACILITY_"))))); return file; }
  async down(signal = "SIGTERM") {
    const child = this.#child;
    this.#child = null;
    if (child && child.exitCode === null && child.signalCode === null) await new Promise((done) => { child.once("exit", done); child.kill(signal); });
  }
  async stop() { await this.down(); if (existsSync(this.dir)) rmSync(this.dir, { recursive: true, force: true }); }
  async as(user) { const client = this.client(); await client.signInAsDevUser(user); return client; }
  client(token = null) { return createClient({ url: this.url, session: "bearer", tokens: { get: () => token, set: (t) => { token = t; } } }); }
}
