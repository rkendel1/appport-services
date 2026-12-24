/**
 * What becomes of a message, person by person, and who types, the whole way with the real bridge: an application that
 * knows only AppPort (presence-consumer.mjs), this host, `@appport/imessage`, the bridge, and Bob's and Carol's devices,
 * which run imsg itself. Apple is played by a courier on this machine (bridges/imessage/e2e), so this is NOT evidence
 * that Apple delivers any of it, or that an iPhone sends or shows it. live-presence.mjs is for that.
 *
 * Needs the built bridge: `cargo build` in bridges/imessage/e2e.
 */
import assert from "node:assert/strict";
import { spawn } from "node:child_process";
import { existsSync, readdirSync, readFileSync } from "node:fs";
import { join } from "node:path";
import { test } from "node:test";
import { BIN, rig, until } from "../../../../bridges/imessage/e2e/rig.mjs";
import { between, hostAt, sleep } from "./support.mjs";

const skip = existsSync(join(BIN, "bridge")) ? false : `no bridge in ${BIN}`;
const at = (name) => `mailto:${name}@local.test`;
const G = "22222222-AAAA-4AAA-8AAA-222222222222";
const bridgeOf = async (r, name) => { const b = await r.bridge(name, { take: false }); b.client.close(); return b; };

/** Alice's bridge and a host beside it, and a group in which Bob has written. */
async function scene(t, offers) {
  const r = await rig(t, "alice", "bob", "carol");
  const bridge = await bridgeOf(r, "alice");
  const dir = join(r.accounts.alice.dir, "appport");
  const way = offers === undefined ? { socket: join(dir, "bridge.sock") } : await between(t, dir, offers);
  const host = await hostAt(join(r.dir, "host"), { support: { socket: way.socket } });
  t.after(() => host.kill());
  const companion = (name, input = {}, key) => host.client("companion").call(`imessage.${name}`, { account: "support", ...input }, key ? { idempotencyKey: key } : undefined);
  const account = async () => (await host.client("companion").call("imessage.accounts.list", {})).items[0];
  await until("the account", async () => (await account()).state === "connected");
  const events = async () => (await host.client("archive").call("appport.events.read", { from: "earliest" })).events;
  const group = { group: G, people: ["alice", "bob", "carol"], to: ["alice"] };
  const does = (who, what, more) => r.upstream.group(who, { what, ...group, ...more });
  const asked = await does("bob", "message", { text: "Shall we meet?" });
  await until("Bob's message", async () => (await events()).some((e) => e.payload.data.id === asked));
  const commands = async (c) => (await r.courier("stats", "alice")).commands.filter((x) => x === c).length;
  /** Someone's device is one process at a time here: it does something once it has stopped listening. */
  const quiet = (...names) => until("them to stop listening", async () => (await Promise.all(names.map(async (n) => (await r.courier("stats", n)).connected))).every((n) => n === 0), 20_000);
  return { r, bridge, way, host, companion, account, events, asked, does, commands, quiet };
}

/** Runs the application; `meanwhile` is what the others do once it waits. What it printed, by step. */
async function consume(t, host, meanwhile) {
  const consumer = spawn(process.execPath, [join(import.meta.dirname, "presence-consumer.mjs"), host.url, host.token("companion")], { stdio: ["ignore", "pipe", "inherit"] });
  const ended = new Promise((done) => consumer.once("exit", done));
  let printed = "";
  consumer.stdout.on("data", (d) => (printed += d));
  const lines = () => printed.trim().split("\n").filter(Boolean).map((l) => JSON.parse(l));
  const told = (what) => lines().filter((l) => l[what]).map((l) => l[what]);
  const one = (what) => told(what)[0];
  await until("it to wait", () => one("waiting") || consumer.exitCode !== null, 30_000);
  await meanwhile({ one, told });
  assert.equal(await ended, 0, printed);
  t.diagnostic(printed);
  return { one, told };
}

test("an application that knows only AppPort sees who has a message, who read it and who types, each for themselves", { skip }, async (t) => {
  const { r, host, asked, does, commands, quiet } = await scene(t);
  const [bob, carol] = await Promise.all([r.upstream.hear("bob", 6), r.upstream.hear("carol", 6)]);
  let answer;
  let again;
  const { one, told } = await consume(t, host, async ({ one, told }) => {
    const message = one("waiting").id;
    await until("both to have heard it", () => [bob, carol].every((h) => h.some((x) => x.text === "At eight?")));
    await quiet("bob", "carol");
    await does("bob", "receipt", { message });
    await does("carol", "receipt", { message });
    await does("carol", "receipt", { message });
    await does("bob", "receipt", { message, read: true });
    await until("the receipts", () => told("receipt").length === 3);
    await does("carol", "typing");
    await does("bob", "typing");
    await does("bob", "typing");
    await until("two who type", () => told("typing").length === 2);
    await does("bob", "typing", { stop: true });
    await until("Bob to stop", () => told("typing").length === 3);
    assert.equal(await commands(102), 0, "nobody was told that anything was read");
    answer = await does("bob", "message", { text: "At eight it is" });
    again = await Promise.all([r.upstream.hear("bob", 5), r.upstream.hear("carol", 5)]);
  });

  assert.deepEqual(one("can"), { delivery: "available", "read.receipts": "available", "read.mark": "available", typing: "available", "typing.send": "available" });
  assert.deepEqual(one("needs"), { delivery: ["imessage.messages.delivery"], "read.receipts": ["imessage.messages.read.receipts"], "read.mark": ["imessage.messages.read.mark"], typing: ["imessage.presence.typing"], "typing.send": ["imessage.presence.typing.send"] });
  assert.deepEqual(one("conversation"), { id: `group:${G}`, last: asked });
  assert.deepEqual([one("typed"), one("sent").status, one("watching")], [["accepted", "accepted"], "accepted", { observing: true }]);
  for (const heard of [bob, carol]) assert.deepEqual(heard.map((h) => ("typing" in h ? [h.typing, h.group, h.by] : h.text)), [[true, G, at("alice")], "At eight?", [false, G, at("alice")]]);

  // Apple's taking it is not its arriving, and what one of them did is not what the other did.
  const nobody = [at("bob"), at("carol")].map((who) => ({ who, state: "unknown" }));
  assert.deepEqual(one("atFirst"), { taken: "accepted", arrived: nobody, read: nobody });
  const { taken, arrived, read } = one("atLast");
  assert.deepEqual([taken, arrived], ["accepted", [at("bob"), at("carol")].map((who) => ({ who, state: "delivered" }))]);
  assert.deepEqual(read.map(({ who, state, at }) => [who, state, at !== undefined]), [[at("bob"), "read", true], [at("carol"), "unknown", false]]);
  const receipt = (name, by) => ({ name: `imessage.message.${name}`, message: one("waiting").id, by: at(by), ...(name === "read" ? { own: false } : {}), where: `group:${G}` });
  assert.deepEqual(told("receipt"), [receipt("delivered", "bob"), receipt("delivered", "carol"), receipt("read", "bob")], "Carol's second is no news");
  const types = (type, who, now, more = {}) => ({ type: `presence.typing.${type}`, who: at(who), where: `group:${G}`, ...more, now: now.map(at) });
  assert.deepEqual(told("typing"), [types("started", "carol", ["carol"]), types("started", "bob", ["carol", "bob"]), types("stopped", "bob", ["carol"], { reason: "stopped" })]);

  // Read when the application said so, to the one who had written it, and that message alone.
  assert.deepEqual(one("marked"), { before: "unknown", done: "dispatched", after: "read" });
  await until("both to hear the rest", () => again.every((heard) => heard.some((h) => h.text === "See you then.")));
  assert.deepEqual(again.map((heard) => heard.filter((h) => h.read || h.text).map((h) => h.read ?? h.text)), [[answer, "See you then."], ["See you then."]]);
  assert.equal(await commands(102), 1);
  assert.equal((await r.courier("stats", "alice")).peak, 1, "one connection to the courier for everything");
  const kept = await host.client("archive").call("appport.events.read", { from: "earliest" });
  assert.ok(kept.events.every((e) => !e.event.name.includes("presence")), "who typed is in no log");
  assert.doesNotMatch(host.log, /local\.test|eight|meet/);

  // Whoever writes messages here sees none of it by that, and says none of it for the account.
  for (const [name, input] of [["messages.delivery", { message: asked }], ["messages.read.receipts", { message: asked }], ["messages.read.mark", { conversation: `group:${G}`, message: asked }], ["presence.typing", {}], ["presence.typing.start", { conversation: `group:${G}` }], ["presence.typing.stop", { conversation: `group:${G}` }]]) {
    await assert.rejects(host.client("assistant").call(`imessage.${name}`, { account: "support", ...input }, /mark|start|stop/.test(name) ? { idempotencyKey: name } : undefined), (e) => e.code === "FORBIDDEN", name);
  }
});

test("where some of it is not offered, or none, the same application says so and goes on writing and reading", { skip, concurrency: 2 }, async (t) => {
  const old = ["react", "reply", "edit", "unsend"];
  const run = async (t, offers) => {
    const s = await scene(t, offers);
    const found = await consume(t, s.host, async ({ one }) => {
      const message = one("waiting").id;
      for (const read of [false, true]) await s.does("bob", "receipt", { message, read });
      await s.does("bob", "typing");
      await s.does("bob", "message", { text: "At eight it is" });
    });
    return { ...s, ...found };
  };
  await Promise.all([
    t.test("a bridge from before all of it", async (t) => {
      const { one, told, commands, account, companion } = await run(t, old);
      assert.deepEqual(Object.values(one("can")), Array(5).fill("unavailable"));
      assert.deepEqual(one("typed"), Array(2).fill({ leftOut: "unavailable" }));
      assert.deepEqual([one("atLast"), one("watching")], [{ arrived: { leftOut: "unavailable" }, read: { leftOut: "unavailable" } }, { leftOut: "unavailable" }], "nothing is shown that nobody said");
      assert.deepEqual([one("marked").done, one("last").status, told("typing").length], [{ leftOut: "unavailable" }, "accepted", 0]);
      // The receipts were events before there was any of this, and still are.
      assert.equal(told("receipt").length, 2);
      assert.equal(await commands(102), 0);
      assert.equal((await account()).interactions.reply, "available");
      // Whoever asks regardless is refused by the code that says so.
      await assert.rejects(companion("presence.typing.start", { conversation: `group:${G}` }, "k"), (e) => e.code === "imessage.NOT_OFFERED");
    }),
    t.test("only what was delivered", async (t) => {
      const { one, told, commands } = await run(t, [...old, "delivery"]);
      assert.deepEqual(one("can"), { delivery: "available", "read.receipts": "unavailable", "read.mark": "unavailable", typing: "unavailable", "typing.send": "unavailable" });
      assert.deepEqual([one("atLast").arrived.map((p) => p.state), one("atLast").read], [["delivered", "unknown"], { leftOut: "unavailable" }]);
      assert.deepEqual([told("typing").length, await commands(102), one("last").status], [0, 0, "accepted"]);
    }),
  ]);
});

test("receipts that came while nothing of ours ran are told afterwards, once; typing from then is over", { skip }, async (t) => {
  const { r, bridge, host, companion, account, events, does } = await scene(t);
  const sent = await companion("messages.send", { conversation: `group:${G}`, text: "At eight?" }, "one");
  await does("bob", "typing");
  const page = await until("Bob to type", async () => { const p = await companion("presence.typing"); return p.typing.length === 1 && p; });
  await bridge.kill();
  const gone = await until("it to be said", async () => { const p = await companion("presence.typing", { cursor: page.cursor }); return !p.observing && p; });
  assert.deepEqual([gone.typing, gone.events.map((e) => [e.type, e.data.reason])], [[], [["presence.typing.stopped", "disconnected"]]]);
  await assert.rejects(companion("messages.delivery", { message: sent.id }), (e) => e.code === "imessage.UNAVAILABLE");
  await host.kill();
  await does("carol", "receipt", { message: sent.id });
  await does("carol", "receipt", { message: sent.id, read: true });
  await does("carol", "typing", { stop: true });
  await bridgeOf(r, "alice");
  await host.up();
  const receipts = async () => (await events()).filter((e) => /\.message\.(delivered|read)$/.test(e.event.name));
  await until("both", async () => (await receipts()).length === 2);
  await sleep(500);
  assert.deepEqual((await receipts()).map((e) => [e.event.name, e.payload.data.message, e.payload.data.by]), [["imessage.message.delivered", sent.id, at("carol")], ["imessage.message.read", sent.id, at("carol")]]);
  await until("the account", async () => (await account()).state === "connected");
  assert.deepEqual((await companion("messages.delivery", { message: sent.id })).participants.map((p) => [p.participant, p.state]), [[at("bob"), "unknown"], [at("carol"), "delivered"]]);
  assert.deepEqual((await companion("presence.typing")).typing, [], "a cursor from before, or none: nobody is said to type who does not");
  assert.deepEqual((await r.courier("stats", "alice")).commands.filter((c) => [100, 102].includes(c)), [100], "and nothing was sent again");
});

test("live-presence.mjs itself, rehearsed: Bob and Carol do what it asks", { skip }, async (t) => {
  const r = await rig(t, "alice", "bob", "carol");
  const env = { ...process.env, BRIDGE: join(BIN, "bridge"), STATE: r.accounts.alice.dir, RECIPIENT: "bob@local.test", SECOND: "carol@local.test", REHEARSAL_COURIER: r.address };
  const child = spawn(process.execPath, [join(import.meta.dirname, "live-presence.mjs")], { env, stdio: ["pipe", "pipe", "pipe"] });
  let [out, err] = ["", ""];
  child.stdout.on("data", (d) => (out += d));
  child.stderr.on("data", (d) => (err += d));
  const ended = new Promise((done) => child.once("exit", done));
  const when = async (text) => { await until(text, () => err.includes(text) || child.exitCode !== null, 30_000); assert.equal(child.exitCode, null, out + err); };
  const answer = async (text, said = "yes") => { await when(text); child.stdin.write(`${said}\n`); };
  const stepped = async (n) => { await until(`step ${n}`, () => out.includes(`"step":"${n}.`), 30_000); return JSON.parse(out.split("\n").find((l) => l.includes(`"step":"${n}.`))); };
  const pair = { people: ["alice", "bob"], to: ["alice"] };
  const bob = (what, more) => r.upstream.group("bob", { what, ...pair, ...more });
  /** The id of the nth message that it sends, as Bob's iPhone would know it. */
  const records = join(r.accounts.alice.dir, "appport/messages");
  const sent = (n) => until(`message ${n}`, () => existsSync(records) && readdirSync(records).filter((f) => f.endsWith(".json")).map((f) => JSON.parse(readFileSync(join(records, f), "utf8"))).filter((m) => m.own).sort((a, b) => a.at - b.at)[n - 1]?.guid, 30_000);

  await when("Type mailto:alice");
  assert.equal((await r.courier("stats", "bob")).unacked.length, 0, "nothing goes out before it is allowed");
  child.stdin.write("mailto:alice@local.test\n");
  const first = await sent(1);
  await bob("receipt", { message: first });
  await answer("send read receipts");
  await when("open the message now");
  await bob("receipt", { message: first, read: true });
  await when("begin a message");
  await bob("typing");
  await bob("typing", { stop: true });
  await when("leave it there");
  await bob("typing");
  await when("write an answer");
  await bob("typing", { stop: true });
  await bob("message", { text: "a private answer" });
  for (const question of ["nothing of Read", "say Read there now", "that someone is typing", "gone again"]) await answer(question);
  await stepped(10);
  const group = await sent(2);
  await bob("receipt", { message: group });
  await r.upstream.group("carol", { what: "receipt", message: group, people: [], to: ["alice"] });
  await when("only the first of them");
  await bob("receipt", { message: group, read: true });
  await when("press Enter");
  const late = await sent(3);
  await bob("receipt", { message: late });
  await bob("typing");
  child.stdin.write("\n");
  const code = await ended;
  t.diagnostic(out);
  assert.equal(code, 0, out + err);
  const steps = out.trim().split("\n").map((l) => JSON.parse(l));
  assert.equal(steps.map((s) => s.step.split(".")[0]).join(" "), "1 2 3 4 5 6 7 8 9 10 11 12 13 14");
  assert.ok(steps.every((s) => s.ok), out);
  assert.match(steps[0].infrastructure, /NOT Apple/);
  assert.deepEqual(steps[11].read.map((p) => p.state).sort(), ["read", "unknown"]);
  assert.doesNotMatch(out, /private|local\.test/);
});
