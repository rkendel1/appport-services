/**
 * The same path as slice.test.mjs, with a real Apple account and a person who answers. It sends real iMessages, so it
 * asks before the first one, and it is never part of CI.
 *
 *   BRIDGE=/path/to/appport-imessage-bridge STATE=~/.imsg RECIPIENT=+15550100 node live.mjs
 *
 * STATE: the directory `imsg setup` and `imsg register` made, for an account you may use for tests.
 * RECIPIENT: the number or address of someone who has agreed to take part and has their phone at hand.
 *
 * Prints one line of JSON per step, without what was said or by whom: keep that as the evidence.
 */
import { spawn } from "node:child_process";
import { existsSync, mkdirSync, mkdtempSync, readdirSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { createInterface } from "node:readline";
import { hostAt } from "./support.mjs";

const need = (name) => process.env[name] ?? (console.error(`${name} is not set. See the top of live.mjs.`), process.exit(64));
const [program, state, recipient] = ["BRIDGE", "STATE", "RECIPIENT"].map(need);
// Set only by slice.test.mjs, which rehearses this file. The result then says so.
const rehearsal = process.env.REHEARSAL_COURIER;
const MINUTES = 60_000;
const input = createInterface({ input: process.stdin })[Symbol.asyncIterator]();
const ask = async (text) => { console.error(`\n>>> ${text}`); return ((await input.next()).value ?? "").trim(); };
const tell = (text) => console.error(`\n>>> ${text}`);
const sleep = (ms) => new Promise((done) => setTimeout(done, ms));
const started = Date.now();
const step = (name, facts) => console.log(JSON.stringify({ step: name, ok: true, seconds: Math.round((Date.now() - started) / 1000), ...facts }));

const inbox = join(state, "appport/inbox");
const waiting = () => (existsSync(inbox) ? readdirSync(inbox).filter((f) => f !== "seen" && !f.endsWith(".part")).length : 0);
async function until(what, check, ms) {
  for (const end = Date.now() + ms; Date.now() < end; await sleep(200)) { const value = await check(); if (value) return value; }
  throw new Error(`${what}: did not happen in ${ms / 1000} s`);
}

let bridge;
let bridgeLog = "";
const startBridge = () => {
  bridge = spawn(program, ["--state", state, ...(rehearsal ? ["--courier", rehearsal] : [])], { stdio: ["ignore", "ignore", "pipe"] });
  bridge.stderr.on("data", (d) => (bridgeLog += d));
};
const kill = (child) => new Promise((done) => { if (child.exitCode !== null || child.signalCode) return done(); child.once("exit", done); child.kill("SIGKILL"); });

const dir = mkdtempSync(join(tmpdir(), "imessage-live-"));
mkdirSync(join(dir, "host"));
let host;
let failure;
try {
  startBridge();
  host = await hostAt(join(dir, "host"), { live: { socket: join(state, "appport/bridge.sock") } });
  const client = () => host.client("assistant");
  const account = async () => (await client().call("imessage.accounts.list", {})).items[0];
  const connected = () => until("the connection to the courier", async () => (await account()).state === "connected", MINUTES);
  await connected();
  step("1. bridge startup, seen through AppPort", { infrastructure: rehearsal ? "a courier on this machine: NOT Apple" : "Apple", registrationExpiresAt: (await account()).registrationExpiresAt });

  const { handle } = await account();
  if ((await ask(`This sends real iMessages from ${handle} to ${recipient}. Type ${handle} to go on.`)) !== handle) throw new Error("not confirmed; nothing was sent");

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

  await client().call("imessage.recipients.resolve", { account: "live", recipients: [recipient] }).then(({ items }) => { if (!items[0].reachable) throw new Error("the recipient has no iMessage"); });
  const word = Math.random().toString(36).slice(2, 7);
  const sent = await client().call("imessage.messages.send", { account: "live", to: [recipient], text: `AppPort test ${word}. Please answer with anything.` }, { idempotencyKey: `live-${word}-${started}` });
  step("3. outbound message, accepted", { message: sent.id, at: sent.at });
  const delivered = await next("the delivery receipt", (e) => e.event.name === "imessage.message.delivered" && e.payload.data.message === sent.id, 3).catch(() => null);
  step("3. outbound message, delivered to the device", { ok: delivered !== null, event: delivered?.eventId });

  tell("Waiting for the answer (5 minutes).");
  const first = await next("the answer", answer([]), 5);
  step("4. inbound message, as an AppPort event", { event: first.eventId, message: first.payload.data.id, sameHandle: first.payload.data.sender === sent.conversation.id });

  const pid = bridge.pid;
  const hold = Number(process.env.HOLD_MINUTES ?? 10);
  tell(`Holding the connection for ${hold} minutes. Nothing to do.`);
  for (const end = Date.now() + hold * MINUTES; Date.now() < end; await sleep(Math.min(5000, hold * MINUTES))) if ((await account()).state !== "connected") throw new Error("the connection was lost while it was held");
  step("2. persistent connection", { minutes: hold, sameProcess: bridge.pid === pid && bridge.exitCode === null, reconnections: (bridgeLog.match(/^disconnected/gm) ?? []).length });

  // Nobody takes what arrives, so what is kept is the bridge's own doing. Which comes first, the disk or the
  // acknowledgment, cannot be seen from here: bridge.test.mjs shows that, on the local courier.
  await host.kill();
  await until("the inbox to be empty", () => waiting() === 0, 5000);
  tell("Please ask the recipient to send a second message now (5 minutes).");
  await until("the second message on disk", () => waiting() > 0, 5 * MINUTES);
  await kill(bridge);
  step("5. on disk before anyone took it, and the bridge killed", { files: waiting() });

  await ask("The bridge is stopped. Ask the recipient to send a third message, and press Enter when they have.");
  startBridge();
  await host.up();
  await connected();
  const second = await next("the second message", answer([first.eventId]), 2);
  const third = await next("the third message", answer([first.eventId, second.eventId]), 5);
  await sleep(rehearsal ? 500 : 30_000);
  await next("", () => true, 1);
  const ids = seen.filter(answer([])).map((e) => e.payload.data.id);
  if (new Set(ids).size !== ids.length) throw new Error("a message reached the application under two event ids");
  step("6. recovered after the restart, each once", { fromDisk: second.eventId, sentWhileStopped: third.eventId, received: ids.length });
  await until("the inbox to be empty", () => waiting() === 0, 10_000);
  step("7. every event above was read over AppPort, and the bridge kept none", { events: seen.length });
} catch (error) {
  failure = error;
  console.log(JSON.stringify({ step: "stopped", ok: false, reason: error.message }));
  console.error(bridgeLog);
} finally {
  await host?.kill().catch(() => undefined);
  if (bridge) await kill(bridge);
  rmSync(dir, { recursive: true, force: true });
}
process.exit(failure ? 1 : 0);
