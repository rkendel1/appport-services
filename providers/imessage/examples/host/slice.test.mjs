/**
 * The whole way, with the real bridge: an application that knows only AppPort, this host, `@appport/imessage`, the
 * bridge, imsg's own encryption and framing, and another person's device. Apple is played by a courier on this machine
 * (bridges/imessage/e2e), so this is NOT evidence about Apple's infrastructure. live.mjs is for that.
 *
 * Needs the built bridge: `cargo build` in bridges/imessage/e2e.
 */
import assert from "node:assert/strict";
import { spawn } from "node:child_process";
import { existsSync } from "node:fs";
import { join } from "node:path";
import { test } from "node:test";
import { BIN, rig, sleep, until } from "../../../../bridges/imessage/e2e/rig.mjs";
import { hostAt } from "./support.mjs";

const skip = existsSync(join(BIN, "bridge")) ? false : `no bridge in ${BIN}`;

/** This host beside an account's bridge. */
async function hostOf(t, r, name) {
  const h = await hostAt(join(r.dir, "host"), { support: { socket: join(r.accounts[name].dir, "appport/bridge.sock") } });
  h.ready = () => until("the account", async () => (await h.client("assistant").call("imessage.accounts.list", {})).items[0].state === "connected");
  t.after(() => h.kill());
  await h.ready();
  return h;
}

test("an application that knows only AppPort finds iMessage, sends, and hears the answer", { skip }, async (t) => {
  const r = await rig(t, "alice", "bob");
  await r.bridge("alice", { take: false }).then((b) => b.client.close());
  const bob = await r.bridge("bob");
  const host = await hostOf(t, r, "alice");

  const consumer = spawn(process.execPath, [join(import.meta.dirname, "consumer.mjs"), host.url, host.token("assistant"), "bob@local.test", "Is the order ready?"], { stdio: ["ignore", "pipe", "inherit"] });
  let printed = "";
  consumer.stdout.on("data", (d) => (printed += d));
  const { event: question } = await until("the question", () => bob.events.find((e) => e.event.kind === "message"));
  assert.equal(question.text, "Is the order ready?");
  assert.equal((await bob.send("alice", "It is.")).ok, true);
  assert.equal(await new Promise((done) => consumer.once("exit", done)), 0);

  const lines = printed.trim().split("\n").map((l) => JSON.parse(l));
  t.diagnostic(printed);
  assert.deepEqual(lines[0].found, { send: { name: "imessage.messages.send", needs: ["imessage.send"], input: ["account", "text"], failures: ["imessage.UNAVAILABLE", "imessage.NOT_REACHABLE", "imessage.NOT_SENT", "imessage.REJECTED", "imessage.UNKNOWN_CONVERSATION", "imessage.NOT_A_MEMBER"] }, received: { name: "imessage.message.received", needs: ["imessage.receive"] } });
  assert.deepEqual([lines[1].sent.status, lines[1].sent.id, lines[1].sent.conversation.id], ["accepted", question.guid, "mailto:bob@local.test"]);
  const events = lines.slice(2).map((l) => l.event);
  assert.deepEqual(events.find((e) => e.name === "imessage.message.delivered").data, { message: question.guid, by: "mailto:bob@local.test", conversation: { id: "mailto:bob@local.test", kind: "direct", participants: ["mailto:bob@local.test"] } });
  assert.deepEqual([events.at(-1).data.text, events.at(-1).data.sender, events.at(-1).data.recipients], ["It is.", "mailto:bob@local.test", ["mailto:alice@local.test"]]);
  assert.equal((await r.courier("stats", "alice")).peak, 1, "one connection to the courier, for sending and receiving");

  // What this client may not do, it may not.
  await assert.rejects(host.client("archive").call("imessage.messages.send", { account: "support", to: ["bob@local.test"], text: "no" }, { idempotencyKey: "x" }), (e) => e.code === "FORBIDDEN");
  await assert.rejects(host.client("assistant").call("imessage.events.read", {}), (e) => e.code === "FORBIDDEN");
  assert.deepEqual(bob.texts(), ["Is the order ready?"]);
  assert.doesNotMatch(host.log, /order ready|It is\.|local\.test/);
});

test("through kills of the bridge and the host at any moment, every message reaches the application, under one id each", { skip }, async (t) => {
  const r = await rig(t, "alice", "bob");
  const start = () => r.run("bridge", ["--state", r.accounts.alice.dir, "--courier", r.address]);
  let bridge = start();
  const bob = await r.bridge("bob");
  const host = await hostOf(t, r, "alice");
  const total = 60;
  let done = false;
  const sending = (async () => {
    for (let i = 0; i < total; i += 1) { assert.equal((await bob.send("alice", `m${i}`)).ok, true); await sleep(60); }
  })();
  const kills = { bridge: 0, host: 0 };
  const killing = (async () => {
    while (!done) {
      await sleep(500 + Math.random() * 700);
      if (done) return;
      if (Math.random() < 0.5) { bridge.kill("SIGKILL"); await bridge.exited; bridge = start(); kills.bridge += 1; } else { await host.kill(); await host.up(); kills.host += 1; }
    }
  })();
  const seen = new Map();
  let repeats = 0;
  let cursor;
  const deadline = Date.now() + 80_000;
  while (seen.size < total && Date.now() < deadline) {
    try {
      const page = await host.client("archive").call("appport.events.read", cursor ? { cursor } : { from: "earliest" });
      assert.equal(page.gap ?? false, false);
      for (const event of page.events) {
        if (event.event.name !== "imessage.message.received") continue;
        if (seen.has(event.eventId)) repeats += 1;
        seen.set(event.eventId, event.payload.data.text);
      }
      cursor = page.cursor;
    } catch (error) { if (error instanceof assert.AssertionError) throw error; }
    await sleep(50);
  }
  done = true;
  await Promise.all([sending, killing]);
  assert.deepEqual([...seen.values()].sort(), Array.from({ length: total }, (_, i) => `m${i}`).sort());
  assert.ok(kills.bridge > 1 && kills.host > 1, JSON.stringify(kills));
  t.diagnostic(`${total} messages, bridge killed ${kills.bridge} times and host ${kills.host}, ${repeats} repeated under the same id, none lost`);
});

test("a message asked for twice is sent once, also when everything was killed in between", { skip }, async (t) => {
  const r = await rig(t, "alice", "bob");
  let alice = await r.bridge("alice", { take: false });
  alice.client.close();
  const bob = await r.bridge("bob");
  const host = await hostOf(t, r, "alice");
  const send = () => host.client("assistant").call("imessage.messages.send", { account: "support", to: ["bob@local.test"], text: "once" }, { idempotencyKey: "invoice-7" });
  const first = await send();
  await host.kill();
  await alice.kill();
  alice = await r.bridge("alice", { take: false });
  alice.client.close();
  await host.up();
  await host.ready();
  assert.deepEqual(await send(), first);
  await bob.send("alice", "x");
  await sleep(300);
  assert.deepEqual(bob.texts(), ["once"]);
});

test("live.mjs itself, rehearsed: Bob does what it asks of the recipient", { skip }, async (t) => {
  const r = await rig(t, "alice", "bob");
  const bob = await r.bridge("bob");
  const env = { ...process.env, BRIDGE: join(BIN, "bridge"), STATE: r.accounts.alice.dir, RECIPIENT: "bob@local.test", REHEARSAL_COURIER: r.address, HOLD_MINUTES: "0.02" };
  const live = async (asked) => {
    const child = spawn(process.execPath, [join(import.meta.dirname, "live.mjs")], { env, stdio: ["pipe", "pipe", "pipe"] });
    const said = { out: "", err: "" };
    child.stdout.on("data", (d) => (said.out += d));
    child.stderr.on("data", (d) => (said.err += d));
    const ended = new Promise((done) => child.once("exit", done));
    await asked((text) => until(text, () => said.err.includes(text) || child.exitCode !== null, 30_000), (line) => child.stdin.write(`${line}\n`));
    return { code: await ended, steps: said.out.trim().split("\n").map((l) => JSON.parse(l)), ...said };
  };
  const refused = await live(async (when, type) => { await when("Type mailto:alice"); type("no"); });
  assert.equal(refused.code, 1);
  assert.equal(refused.steps.at(-1).reason, "not confirmed; nothing was sent");
  assert.deepEqual(bob.texts(), []);

  const done = await live(async (when, type) => {
    await when("Type mailto:alice");
    type("mailto:alice@local.test");
    await when("Waiting for the answer");
    await bob.send("alice", "a private answer");
    await when("second message now");
    await bob.send("alice", "two");
    await when("press Enter");
    await bob.send("alice", "three");
    type("");
  });
  t.diagnostic(done.out);
  assert.equal(done.code, 0, done.out + done.err);
  assert.deepEqual(done.steps.map((s) => s.step[0]).join(""), "13342567");
  assert.ok(done.steps.every((s) => s.ok));
  assert.match(done.steps[0].infrastructure, /NOT Apple/);
  assert.doesNotMatch(done.out, /private answer|local\.test/);
});
