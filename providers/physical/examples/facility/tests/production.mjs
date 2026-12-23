/**
 * The application as an operator deploys it: the published AppBoundry host in its production environment, running the
 * artifact, over TLS, with accounts and sessions its operator issues. No development sign-in, no plain-HTTP provider.
 *
 * What is not a production: the certificates are from an authority made here, and it is one machine.
 */
import { execFile, execFileSync, spawn } from "node:child_process";
import { createHash, randomBytes } from "node:crypto";
import { mkdirSync, mkdtempSync, readFileSync, rmSync, writeFileSync } from "node:fs";
import { request as httpRequest } from "node:http";
import { createServer as createHttpsServer } from "node:https";
import { tmpdir } from "node:os";
import { join } from "node:path";
import * as tls from "node:tls";
import { promisify } from "node:util";
import { createClient } from "@feltdb/feltkit/client";
import { freePort } from "../../../dist/test/support/broker.js";
import { artifact, eventually, example } from "./app.mjs";

const appboundry = join(example, "node_modules/@appport/appboundry/dist/bin.js");
const PEOPLE = { vera: ["visitor"], tariq: ["technician"], olga: ["operator"], oscar: ["operator"], observer: ["observer", "service"] };

let authority;
/** Certificates for 127.0.0.1, trusted by this process and by whatever is started with `file`. */
export function certificates() {
  if (authority) return authority;
  const dir = mkdtempSync(join(tmpdir(), "facility-ca-"));
  const ssl = (...args) => execFileSync("openssl", args, { cwd: dir, stdio: "pipe" });
  ssl("req", "-x509", "-newkey", "rsa:2048", "-nodes", "-keyout", "ca.key", "-out", "ca.crt", "-days", "1", "-subj", "/CN=facility test authority");
  ssl("req", "-newkey", "rsa:2048", "-nodes", "-keyout", "leaf.key", "-out", "leaf.csr", "-subj", "/CN=127.0.0.1");
  writeFileSync(join(dir, "san"), "subjectAltName=IP:127.0.0.1\n");
  ssl("x509", "-req", "-in", "leaf.csr", "-CA", "ca.crt", "-CAkey", "ca.key", "-CAcreateserial", "-out", "leaf.crt", "-days", "1", "-extfile", "san");
  const [ca, key, cert] = ["ca.crt", "leaf.key", "leaf.crt"].map((f) => readFileSync(join(dir, f), "utf8"));
  tls.setDefaultCACertificates([...tls.getCACertificates("default"), ca]);
  process.once("exit", () => rmSync(dir, { recursive: true, force: true }));
  return (authority = { file: join(dir, "ca.crt"), key, cert });
}

/** What ends TLS in front of a service. `route` picks the port for a path. */
export async function front(route) {
  const { key, cert } = certificates();
  const server = createHttpsServer({ key, cert }, (req, res) => {
    const up = httpRequest({ host: "127.0.0.1", port: route(req.url), method: req.method, path: req.url, headers: { ...req.headers, "x-forwarded-proto": "https", "x-forwarded-host": req.headers.host } }, (answer) => { res.writeHead(answer.statusCode ?? 502, answer.headers); answer.pipe(res); });
    up.on("error", () => res.socket?.destroy());
    req.pipe(up);
  });
  await new Promise((done) => server.listen(0, "127.0.0.1", done));
  return { url: `https://127.0.0.1:${server.address().port}`, close: () => new Promise((done) => { server.closeAllConnections(); server.close(done); }) };
}

export class Production {
  output = "";
  sessions = {};
  #child = null;
  /** `companion`: the program that runs an artifact's component (appboundry's appboundry-companion); without it there is no EVE. */
  static async start(plant, application, { settings = {}, companion } = {}) {
    const app = new Production();
    app.dir = mkdtempSync(join(tmpdir(), "facility-production-"));
    app.state = join(app.dir, "state");
    app.companion = companion;
    try {
      app.artifact = await artifact();
      app.plantFront = await front(() => plant.port);
      app.file("bindings.json", { bindings: plant.bindings(application, { url: `${app.plantFront.url}/appport` }) });
      app.file("settings.json", settings);
      await app.admin("bootstrap", "--operator", "op", "--artifact", app.artifact);
      for (const [id, [role, type]] of Object.entries(PEOPLE)) {
        await app.admin("users", "add", id, "--role", role, "--name", id, ...(type ? ["--type", type] : []));
        app.sessions[id] = JSON.parse(await app.admin("sessions", "issue", "--user", id, "--json")).token;
      }
      app.componentToken = randomBytes(32).toString("base64url");
      app.file("component-tokens.json", { eve: createHash("sha256").update(app.componentToken).digest("hex") });
      app.port = await freePort();
      app.evePort = await freePort();
      app.appFront = await front((path) => (path.startsWith("/eve/") ? app.evePort : app.port));
      app.url = app.appFront.url;
      await app.up();
      return app;
    } catch (error) { await app.stop(); throw error; }
  }
  file(name, value) { writeFileSync(join(this.dir, name), typeof value === "string" ? value : JSON.stringify(value), { mode: 0o600 }); return join(this.dir, name); }
  async admin(...args) { return (await promisify(execFile)(process.execPath, [appboundry, "admin", ...args, "--state", this.state], { cwd: this.dir, timeout: 60_000 })).stdout; }
  #spawn(args, env) {
    const child = spawn(process.execPath, args, { cwd: this.dir, env: { PATH: process.env.PATH, HOME: this.dir, NODE_EXTRA_CA_CERTS: certificates().file, ...env }, stdio: ["ignore", "pipe", "pipe"] });
    for (const stream of [child.stdout, child.stderr]) stream.on("data", (chunk) => { this.output += chunk; });
    return child;
  }
  async up() {
    const child = this.#child = this.#spawn([appboundry, "run", this.artifact, "--environment", "production", "--state", this.state, "--port", String(this.port), "--capabilities", join(this.dir, "bindings.json"), "--settings", join(this.dir, "settings.json")], { APPBOUNDRY_COMPONENT_TOKENS_FILE: join(this.dir, "component-tokens.json") });
    await eventually(async () => { if (child.exitCode !== null) throw new Error(this.output); return (await this.as("vera")).query({ name: "assets:scan" }, { scanned: "nothing" }).then(() => true); }, () => `AppBoundry\n${this.output}`, 40_000);
  }
  /** The artifact's component, given the credential Org EVE's administrator issued. */
  async eveUp({ url, token, grant }) {
    const held = join(this.dir, "credentials");
    mkdirSync(held, { recursive: true, mode: 0o700 });
    for (const [id, value] of Object.entries({ "org-eve-url": url, "org-eve-token": token, "org-eve-grant": grant })) this.file(`credentials/${id}`, value);
    this.eve = this.#spawn([...this.companion], {
      APPBOUNDRY_ARTIFACT: this.artifact, APPBOUNDRY_COMPONENT: "eve", APPBOUNDRY_GUEST_URL: `http://127.0.0.1:${this.port}`, PORT: String(this.evePort),
      APPBOUNDRY_GUEST_TOKEN_FILE: this.file("eve.token", this.componentToken), APPBOUNDRY_CREDENTIALS_DIR: held, APPBOUNDRY_ENVIRONMENT: "production",
    });
    return eventually(async () => { if (this.eve.exitCode !== null) throw new Error(this.output); return (await fetch(`${this.url}/eve/manifest.json`)).ok; }, () => `the EVE component\n${this.output.slice(-2000)}`, 20_000);
  }
  async eveHealth() { return (await fetch(`http://127.0.0.1:${this.evePort}/_component/health`)).json(); }
  async down(signal = "SIGTERM", child = this.#child) { if (child && child.exitCode === null && child.signalCode === null) await new Promise((done) => { child.once("exit", done); child.kill(signal); }); }
  async stop() {
    await this.down("SIGTERM", this.eve); await this.down();
    await this.appFront?.close(); await this.plantFront?.close();
    rmSync(this.dir, { recursive: true, force: true });
  }
  async as(user) { return this.client(this.sessions[user]); }
  client(token) { return createClient({ url: `https://${new URL(this.url).host}`, session: "bearer", tokens: { get: () => token, set() {} } }); }
}
