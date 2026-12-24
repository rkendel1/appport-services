/** Runs a host as its own process, and speaks to it as an application does. For the checks in this directory. */
import { spawn } from "node:child_process";
import { mkdirSync, mkdtempSync, readFileSync, rmSync } from "node:fs";
import { createConnection, createServer } from "node:net";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { createInterface } from "node:readline";
import { createClient } from "@appport/client";
import { createHttpTransport } from "@appport/transport-http";

const freePort = () => new Promise((done) => { const s = createServer().listen(0, "127.0.0.1", () => { const { port } = s.address(); s.close(() => done(port)); }); });

/** `dir` keeps the host's tokens and events; started again after `kill`, it has the same address and the same past. */
export async function hostAt(dir, accounts, { program = "host.mjs", env: more = {} } = {}) {
  const port = await freePort();
  const env = { ...process.env, HOST_DIR: dir, PORT: String(port), ACCOUNTS: JSON.stringify(accounts), ...more };
  const host = { url: `http://127.0.0.1:${port}/appport`, filesUrl: `http://127.0.0.1:${port}/files`, log: "" };
  host.up = async () => {
    host.child = spawn(process.execPath, [join(import.meta.dirname, program)], { env, stdio: ["ignore", "pipe", "pipe"] });
    host.child.stderr.on("data", (d) => (host.log += d));
    await new Promise((done, fail) => { host.child.stdout.once("data", done); host.child.once("exit", (code) => fail(new Error(`the host ended with ${code}: ${host.log}`))); });
    host.child.removeAllListeners("exit");
  };
  host.kill = () => new Promise((done) => { host.child.once("exit", done); host.child.kill("SIGKILL"); });
  host.token = (client) => JSON.parse(readFileSync(join(dir, "tokens.json"), "utf8"))[client];
  host.client = (as) => createClient({ transport: createHttpTransport({ url: host.url, headers: { authorization: `Bearer ${host.token(as)}` } }) });
  await host.up();
  return host;
}

/** The bridge's socket as the host finds it, where the bridge says of itself what `offers` is: as an older one would, or one that has lost something. */
export async function between(t, dir, offers) {
  const p = { offers, socket: join(dir, "between.sock"), open: new Set() };
  const server = createServer((host) => {
    const bridge = createConnection(join(dir, "bridge.sock"));
    for (const s of [host, bridge]) { p.open.add(s); s.on("error", () => {}).on("close", () => { host.destroy(); bridge.destroy(); }); }
    host.pipe(bridge);
    createInterface({ input: bridge }).on("line", (line) => {
      const said = JSON.parse(line);
      if (["hello", "status"].includes(said.type)) said.acts = p.offers;
      host.write(`${JSON.stringify(said)}\n`);
    });
  });
  await new Promise((done) => server.listen(p.socket, done));
  p.drop = () => { for (const s of p.open) s.destroy(); p.open.clear(); };
  t.after(() => { p.drop(); server.close(); });
  return p;
}

export const sleep = (ms) => new Promise((done) => setTimeout(done, ms));
const MINUTES = 60_000;

/**
 * What the live scripts have in common: a real account's bridge, a host beside it, a person at the terminal
 * who says yes before anything is sent, and one line of JSON for each step that happened. Ends the process.
 */
export async function live(program, steps, { as = "assistant", others = [] } = {}) {
  const need = (name) => process.env[name] ?? (console.error(`${name} is not set. See the top of the file.`), process.exit(64));
  const [bridgeProgram, state, recipient] = ["BRIDGE", "STATE", "RECIPIENT"].map(need);
  // Set only by the tests, which rehearse this. The result then says so.
  const rehearsal = process.env.REHEARSAL_COURIER;
  const input = createInterface({ input: process.stdin })[Symbol.asyncIterator]();
  const tell = (text) => console.error(`\n>>> ${text}`);
  const ask = async (text) => { tell(text); return ((await input.next()).value ?? "").trim(); };
  const started = Date.now();
  const step = (name, facts) => console.log(JSON.stringify({ step: name, ok: true, seconds: Math.round((Date.now() - started) / 1000), ...facts }));
  async function until(what, check, ms) {
    for (const end = Date.now() + ms; Date.now() < end; await sleep(200)) { const value = await check(); if (value) return value; }
    throw new Error(`${what}: did not happen in ${ms / 1000} s`);
  }
  const bridge = {
    log: "",
    start() {
      bridge.child = spawn(bridgeProgram, ["--state", state, ...(rehearsal ? ["--courier", rehearsal] : [])], { stdio: ["ignore", "ignore", "pipe"] });
      bridge.child.stderr.on("data", (d) => (bridge.log += d));
    },
    kill: () => new Promise((done) => { const { child } = bridge; if (!child || child.exitCode !== null || child.signalCode) return done(); child.once("exit", done); child.kill("SIGKILL"); }),
  };

  const dir = mkdtempSync(join(tmpdir(), "imessage-live-"));
  mkdirSync(join(dir, "host"));
  let host;
  let failure;
  try {
    bridge.start();
    host = await hostAt(join(dir, "host"), { support: { socket: join(state, "appport/bridge.sock") } }, { program });
    const client = () => host.client(as);
    const account = async () => (await client().call("imessage.accounts.list", {})).items[0];
    const connected = () => until("the connection to the courier", async () => (await account()).state === "connected", MINUTES);
    await connected();
    step("1. bridge startup, seen through AppPort", { infrastructure: rehearsal ? "a courier on this machine: NOT Apple" : "Apple", registrationExpiresAt: (await account()).registrationExpiresAt });

    const { handle } = await account();
    if ((await ask(`This sends real iMessages from ${handle} to ${[recipient, ...others].join(", ")}. Type ${handle} to go on.`)) !== handle) throw new Error("not confirmed; nothing was sent");
    const { items: [found] } = await client().call("imessage.recipients.resolve", { account: "support", recipients: [recipient] });
    if (!found.reachable) throw new Error("the recipient has no iMessage");

    // Every event as an application gets it: from the host's log, over HTTP.
    let { cursor } = await client().call("appport.events.read", {});
    const seen = [];
    const next = (what, match, minutes) => until(what, async () => {
      const page = await client().call("appport.events.read", { cursor });
      cursor = page.cursor;
      seen.push(...page.events);
      return seen.find(match);
    }, minutes * MINUTES);
    // People may answer from an address when a number was written to, so any message that comes counts, and it says which.
    const answer = (after) => (e) => e.event.name === "imessage.message.received" && !after.includes(e.eventId);
    await steps({ state, recipient, rehearsal, ask, tell, step, until, client, account, connected, host, bridge, next, answer, seen, MINUTES });
  } catch (error) {
    failure = error;
    console.log(JSON.stringify({ step: "stopped", ok: false, reason: error.message }));
    console.error(bridge.log);
  } finally {
    await host?.kill().catch(() => undefined);
    await bridge.kill();
    rmSync(dir, { recursive: true, force: true });
  }
  process.exit(failure ? 1 : 0);
}
