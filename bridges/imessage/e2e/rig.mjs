// Runs the local courier and bridges against it. Local means local: nothing here reaches Apple.
import { execFile, execFileSync, spawn } from "node:child_process";
import { createHash, randomBytes } from "node:crypto";
import { mkdtempSync, readFileSync, rmSync, readdirSync, writeFileSync } from "node:fs";
import { createConnection } from "node:net";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { createInterface } from "node:readline";
import { promisify } from "node:util";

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

export const sha256 = (bytes) => createHash("sha256").update(bytes).digest("hex");

/** Files of `size` bytes that begin as such files do. Only the beginning is real: nothing here plays them. */
export const media = {
  image: (size = 3000) => ({ name: "photo.png", mimeType: "image/png", bytes: started(size, "89504e470d0a1a0a0000000d4948445200000280000001e00802000000") }),
  video: (size = 5000) => ({ name: "clip.mov", mimeType: "video/quicktime", bytes: started(size, "00000014667479707174202000000200717420200000") }),
  audio: (size = 4000) => ({ name: "voice.caf", mimeType: "audio/x-caf", bytes: started(size, "63616666000100006465736300000000") }),
  document: (size = 6000) => ({ name: "Bill & \"terms\" <2>.pdf", mimeType: "application/pdf", bytes: started(size, Buffer.from("%PDF-1.7\n").toString("hex")) }),
};
function started(size, hex) {
  const bytes = randomBytes(size);
  bytes.set(Buffer.from(hex, "hex"));
  return bytes;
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
    // "alice", "+15550100"; "alice#2" is another device of alice's.
    const [who] = name.split("#");
    accounts[name] = { dir: join(dir, name), handle: who.startsWith("+") ? `tel:${who}` : `mailto:${who}@local.test` };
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

  /** Apple is there, and says nothing, until told to go on. */
  courier.pause = (on) => courierProcess.kill(on ? "SIGSTOP" : "SIGCONT");

  /** Tells the content store how to behave, and hears what it was asked for. */
  const store = (faults = {}) => new Promise((done) => {
    answers.push(done);
    control.send({ op: "store", ...faults });
  });

  /** Starts a bridge and connects to it, taking its events unless told to leave them. */
  const bridge = async (name, { take = true, attachments = false, conversations = false, interactions = false, presence = false, connected = true, args = [] } = {}) => {
    const child = run("bridge", ["--state", accounts[name].dir, "--courier", address, ...args]);
    const b = { child, events: [], status: null, all: [], take };
    const calls = new Map();
    let next = 0;
    b.attach = async () => {
      const files = join(accounts[name].dir, "appport/bridge.files");
      b.files = () => readdirSync(files).sort();
      b.file = (n) => readFileSync(join(files, n));
      /** Puts a file down to be sent, and describes it. */
      b.put = ({ name: called, mimeType, bytes }) => {
        const file = crypto.randomUUID();
        writeFileSync(join(files, file), bytes, { mode: 0o600 });
        return { file, name: called, mimeType, size: bytes.length, sha256: sha256(bytes) };
      };
      b.client = await jsonLines(join(accounts[name].dir, "appport/bridge.sock"), (line) => {
        b.all.push(line);
        if (line.type === "typing") line.heard = Date.now();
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
    b.sendFiles = (to, files, text = "", guid = crypto.randomUUID().toUpperCase()) => b.call({ type: "send", guid, to: [accounts[to].handle], text, attachments: files.map(b.put) });
    b.fetch = (id, max = 1e9) => b.call({ type: "fetch", id, max });
    b.attachments = () => b.events.filter((e) => e.event.kind === "attachment").map((e) => e.event);
    b.news = (what) => b.events.filter((e) => e.event.kind === "conversation" && (!what || e.event.what === what)).map((e) => e.event);
    if (attachments) b.client.send({ type: "attachments" });
    if (conversations) b.client.send({ type: "conversations" });
    if (interactions) b.client.send({ type: "interactions" });
    if (presence) b.client.send({ type: "presence" });
    b.typing = () => b.all.filter((line) => line.type === "typing");
    if (connected) await until("the connection", () => b.status?.connected);
    return b;
  };
  /** Another person's device, running imsg itself. */
  const upstream = (from, to, what) => execFileSync(join(BIN, "upstream"), ["send", address, accounts[from].dir, accounts[to].handle, what], { stdio: "pipe" });
  upstream.file = (from, to, path, mimeType, caption) => String(execFileSync(join(BIN, "upstream"), ["file", address, accounts[from].dir, accounts[to].handle, path, mimeType, caption])).trim();
  const handles = (names) => names?.map((n) => accounts[n]?.handle ?? n);
  /** That device writes to a group or changes it: `{ what, group, people, to, now, … }`, people by their names here. */
  upstream.group = async (from, { people, to, now, ...more }) => (await promisify(execFile)(join(BIN, "upstream"), ["group", address, accounts[from].dir, JSON.stringify({ ...more, people: handles(people), ...(to ? { to: handles(to) } : {}), ...(now ? { now: handles(now) } : {}) })])).stdout.trim();
  /** What that device makes of what it gets. */
  upstream.hear = async (name, seconds) => {
    const heard = [];
    const child = run("upstream", ["hear", address, accounts[name].dir, String(seconds)]);
    createInterface({ input: child.stdout }).on("line", (line) => heard.push(JSON.parse(line)));
    await until(`${name} to listen`, () => heard.shift());
    return heard;
  };
  const probe = (a, b) => JSON.parse(execFileSync(join(BIN, "upstream"), ["probe", address, commands, accounts[a].dir, accounts[b].dir]));
  const inbox = (name) => readdirSync(join(accounts[name].dir, "appport/inbox")).filter((f) => f !== "seen");
  return { dir, accounts, address, courier, store, bridge, run, upstream, probe, inbox };
}
