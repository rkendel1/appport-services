/** Runs this application as its own process and calls it as its client does. */
import { execFile, spawn } from "node:child_process";
import { cpSync, mkdtempSync, rmSync, symlinkSync } from "node:fs";
import { tmpdir } from "node:os";
import { dirname, join, resolve } from "node:path";
import { fileURLToPath } from "node:url";
import { promisify } from "node:util";
import { createClient } from "@feltdb/feltkit/client";
import { freePort } from "../../../dist/test/support/broker.js";

const example = resolve(dirname(fileURLToPath(import.meta.url)), "..");
const cli = join(example, "node_modules/@feltdb/feltkit/bin/feltkit.js");

export async function eventually(read, what, ms = 10_000) {
  const end = Date.now() + ms;
  for (let last; ; await new Promise((r) => setTimeout(r, 50))) {
    try { const value = await read(); if (value) return value; } catch (error) { last = error; }
    if (Date.now() > end) throw new Error(`still waiting for ${what}`, { cause: last });
  }
}

export class App {
  output = "";
  #child = null;
  /** A copy, so each test has state of its own. */
  static async start(env) {
    const app = new App();
    app.dir = mkdtempSync(join(tmpdir(), "facility-"));
    cpSync(example, app.dir, { recursive: true, filter: (from) => !/node_modules|\.feltkit$|\/tests$/.test(from.slice(example.length)) });
    symlinkSync(join(example, "node_modules"), join(app.dir, "node_modules"));
    app.env = env;
    app.port = await freePort();
    app.url = `http://127.0.0.1:${app.port}`;
    try { await app.up(); } catch (error) { await app.stop(); throw error; }
    return app;
  }
  async up() {
    const child = this.#child = spawn(process.execPath, [cli, "dev", "--port", String(this.port)], { cwd: this.dir, env: { ...process.env, FELTKIT_TELEMETRY: "0", ...this.env }, stdio: ["ignore", "pipe", "pipe"] });
    for (const stream of [child.stdout, child.stderr]) stream.on("data", (chunk) => { this.output += chunk; });
    await eventually(async () => {
      if (child.exitCode !== null) throw new Error(this.output);
      return (await fetch(`${this.url}/_feltkit/health`)).ok;
    }, `the application\n${this.output}`, 30_000);
  }
  async down(signal = "SIGTERM") {
    const child = this.#child;
    this.#child = null;
    if (child && child.exitCode === null && child.signalCode === null) await new Promise((done) => { child.once("exit", done); child.kill(signal); });
  }
  async stop() { await this.down(); rmSync(this.dir, { recursive: true, force: true }); }
  async as(user) {
    const client = this.#client();
    await client.signInAsDevUser(user);
    return client;
  }
  /** A session as an operator issues one, to an agent or to another application. */
  async session(id, type, role) {
    const { stdout } = await promisify(execFile)(process.execPath, [cli, "session", "create", "--id", id, "--type", type, "--role", role, "--json"], { cwd: this.dir });
    return JSON.parse(stdout).token;
  }
  async agent(role) { return this.#client(await this.session("agent:helper", "agent", role)); }
  async service(id, role) { return this.#client(await this.session(id, "service", role)); }
  #client(token = null) { return createClient({ url: this.url, session: "bearer", tokens: { get: () => token, set: (t) => { token = t; } } }); }
}
