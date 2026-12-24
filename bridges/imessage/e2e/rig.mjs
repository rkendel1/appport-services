// Runs the local courier and bridges against it. Local means local: nothing here reaches Apple.
import { execFileSync, spawn } from "node:child_process";
import { mkdtempSync, rmSync, readdirSync } from "node:fs";
import { createConnection } from "node:net";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { createInterface } from "node:readline";

export const BIN = process.env.IMESSAGE_E2E_BIN ?? join(import.meta.dirname, "target/debug");
export const sleep = (ms) => new Promise((done) => setTimeout(done, ms));

export async function until(what, check, ms = 15_000) {
  const end = Date.now() + ms;
  for (;;) {
    const value = await check();
    if (value) return value;
    if (Date.now() > end) throw new Error(`timed out waiting for ${what}`);
    await sleep(20);
  }
}

/** One side of a JSON-lines socket. */
async function jsonLines(path, onLine) {
  const socket = await until(path, () => new Promise((done) => {
    const s = createConnection(path, () => done(s)).on("error", () => done(null));
  }));
  socket.on("error", () => {});
  createInterface({ input: socket }).on("line", (line) => onLine(JSON.parse(line))).on("error", () => {});
  return { send: (value) => socket.write(`${JSON.stringify(value)}\n`), close: () => socket.destroy() };
}

export async function rig(t, ...names) {
  const dir = mkdtempSync(join(tmpdir(), "imessage-e2e-"));
  const children = new Set();
  t.after(async () => {
    for (const child of children) child.kill("SIGKILL");
    await sleep(50);
    rmSync(dir, { recursive: true, force: true });
  });
  const run = (name, args, options = {}) => {
    const child = spawn(join(BIN, name), args, { stdio: ["ignore", "pipe", "pipe"], ...options });
    children.add(child);
    child.log = "";
    child.stderr.on("data", (d) => (child.log += d));
    child.exited = new Promise((done) => child.on("exit", (code) => done(code)));
    return child;
  };
  const accounts = {};
  for (const name of names) {
    accounts[name] = { dir: join(dir, name), handle: `mailto:${name}@local.test` };
    execFileSync(join(BIN, "local-courier"), ["init", accounts[name].dir, accounts[name].handle]);
  }
  const commands = join(dir, "courier.sock");
  const courierProcess = run("local-courier", ["serve", commands, ...names.map((n) => accounts[n].dir)]);
  const address = await new Promise((done) => courierProcess.stdout.once("data", (d) => done(String(d).trim())));

  const answers = [];
  const control = await jsonLines(commands, (line) => answers.shift()(line));
  /** Asks the courier for something, about one account. */
  const courier = (op, name, more = {}) => new Promise((done) => {
    answers.push(done);
    control.send({ op, handle: accounts[name].handle, ...more });
  });

  /** Starts a bridge and connects to it, taking its events unless told to leave them. */
  const bridge = async (name, { take = true, args = [] } = {}) => {
    const child = run("bridge", ["--state", accounts[name].dir, "--courier", address, ...args]);
    const b = { child, events: [], status: null, all: [], take };
    const calls = new Map();
    let next = 0;
    b.attach = async () => {
      b.client = await jsonLines(join(accounts[name].dir, "appport/bridge.sock"), (line) => {
        b.all.push(line);
        if (line.type === "hello" || line.type === "status") b.status = line;
        if (line.type === "result") calls.get(line.call)?.(line);
        if (line.type === "event") {
          b.events.push(line);
          if (b.take) b.client.send({ type: "ack", seq: line.seq });
        }
      });
    };
    b.call = (request) => new Promise((done) => {
      const call = `c${(next += 1)}`;
      calls.set(call, done);
      b.client.send({ call, ...request });
    });
    b.send = (to, text, guid = crypto.randomUUID().toUpperCase()) => b.call({ type: "send", guid, to: [accounts[to].handle], text });
    b.texts = () => b.events.filter((e) => e.event.kind === "message").map((e) => e.event.text);
    b.kill = async () => {
      child.kill("SIGKILL");
      b.client.close();
      await child.exited;
    };
    await b.attach();
    await until("the connection", () => b.status?.connected);
    return b;
  };
  /** Another person's device, running imsg itself. */
  const upstream = (from, to, what) => execFileSync(join(BIN, "upstream"), ["send", address, accounts[from].dir, accounts[to].handle, what], { stdio: "pipe" });
  const probe = (a, b) => JSON.parse(execFileSync(join(BIN, "upstream"), ["probe", address, commands, accounts[a].dir, accounts[b].dir]));
  const inbox = (name) => readdirSync(join(accounts[name].dir, "appport/inbox")).filter((f) => f !== "seen");
  return { dir, accounts, address, courier, bridge, run, upstream, probe, inbox };
}
