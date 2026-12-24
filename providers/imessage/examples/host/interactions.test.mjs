/**
 * Reactions, answers, edits and taking back the whole way, with the real bridge: an application that knows only AppPort
 * (interactions-consumer.mjs), this host, `@appport/imessage`, the bridge, and Bob's device, which runs imsg itself.
 * Apple is played by a courier on this machine (bridges/imessage/e2e), so this is NOT evidence about Apple's
 * infrastructure or about what an iPhone makes of it. live-interactions.mjs is for that.
 *
 * Needs the built bridge: `cargo build` in bridges/imessage/e2e.
 */
import assert from "node:assert/strict";
import { spawn } from "node:child_process";
import { existsSync } from "node:fs";
import { createConnection, createServer } from "node:net";
import { join } from "node:path";
import { createInterface } from "node:readline";
import { test } from "node:test";
import { BIN, rig, until } from "../../../../bridges/imessage/e2e/rig.mjs";
import { hostAt } from "./support.mjs";

const skip = existsSync(join(BIN, "bridge")) ? false : `no bridge in ${BIN}`;
const at = (name) => `mailto:${name}@local.test`;
const pair = { people: ["alice", "bob"], to: ["alice"] };
const bridgeOf = async (r, name) => { const b = await r.bridge(name, { take: false }); b.client.close(); return b; };

/** The bridge's socket as the host finds it, where the bridge says of itself what `offers` is: as an older one would, or one that has lost something. */
async function between(t, r, offers) {
  const p = { offers, socket: join(r.accounts.alice.dir, "appport/between.sock"), open: new Set() };
  const server = createServer((host) => {
    const bridge = createConnection(join(r.accounts.alice.dir, "appport/bridge.sock"));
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

/** Alice's bridge and a host beside it, and a message from Bob. */
async function scene(t, offers) {
  const r = await rig(t, "alice", "bob");
  const bridge = await bridgeOf(r, "alice");
  const way = offers === undefined ? { socket: join(r.accounts.alice.dir, "appport/bridge.sock") } : await between(t, r, offers);
  const host = await hostAt(join(r.dir, "host"), { support: { socket: way.socket } });
  t.after(() => host.kill());
  const correspondent = () => host.client("correspondent");
  const account = async () => (await correspondent().call("imessage.accounts.list", {})).items[0];
  await until("the account", async () => (await account()).state === "connected");
  const events = async () => [...new Map((await host.client("archive").call("appport.events.read", { from: "earliest" })).events.map((e) => [e.eventId, e])).values()];
  const asked = await r.upstream.group("bob", { what: "message", text: "Are you coming tonight?", ...pair });
  await until("Bob's message", async () => (await events()).some((e) => e.payload.data.id === asked));
  const bob = (what, message, more) => r.upstream.group("bob", { what, message, ...pair, ...more });
  return { r, bridge, way, host, correspondent, account, events, asked, bob };
}

/** Runs the application; `meanwhile` is what Bob does once it waits. What it printed, by step. */
async function consume(t, host, meanwhile) {
  const consumer = spawn(process.execPath, [join(import.meta.dirname, "interactions-consumer.mjs"), host.url, host.token("correspondent")], { stdio: ["ignore", "pipe", "inherit"] });
  const ended = new Promise((done) => consumer.once("exit", done));
  let printed = "";
  consumer.stdout.on("data", (d) => (printed += d));
  await until("it to wait", () => /"waiting".*\n/.test(printed) || consumer.exitCode !== null, 30_000);
  const lines = () => printed.trim().split("\n").map((l) => JSON.parse(l));
  await meanwhile(lines());
  assert.equal(await ended, 0, printed);
  t.diagnostic(printed);
  return { one: (what) => lines().find((l) => l[what])[what], events: lines().filter((l) => l.event).map((l) => l.event) };
}

test("an application that knows only AppPort reacts, answers, edits, takes back, and follows what others do", { skip }, async (t) => {
  const { r, host, asked, bob } = await scene(t);
  const heard = await r.upstream.hear("bob", 8);
  const { one, events } = await consume(t, host, async (lines) => {
    const said = (what) => lines.find((l) => l[what])[what];
    await until("Bob to have heard all of it", () => heard.some((h) => h.text === "Anything else?"));
    // His device is one process at a time here, so it does the rest once it has stopped listening.
    await until("Bob to stop listening", async () => (await r.courier("stats", "bob")).connected === 0, 20_000);
    await bob("react", said("replied").id, { reaction: 1 });
    await bob("react", said("edited").message, { reaction: 6, emoji: "🍰" });
    await bob("react", said("replied").id, { reaction: 1, remove: true });
    await bob("edit", asked, { text: "Are you both coming tonight?" });
    const slip = await bob("message", undefined, { text: "And bring Eve's present" });
    await bob("unsend", slip);
    await bob("message", undefined, { text: "See you then", replyTo: said("waiting").id });
  });

  assert.deepEqual(one("can"), { react: "available", reply: "available", edit: "available", unsend: "available", delete: "unsupported" });
  assert.deepEqual(one("needs"), {
    react: [["imessage.messages.react"], ["imessage.message.reaction"]], reply: [["imessage.messages.reply"], ["imessage.message.reply"]],
    edit: [["imessage.messages.edit"], ["imessage.message.edit"]], unsend: [["imessage.messages.unsend"], ["imessage.message.unsend"]],
  });
  assert.deepEqual(one("conversation"), { id: at("bob"), messages: [{ id: asked, from: at("bob"), text: "Are you coming tonight?", reactions: [] }] });
  for (const what of ["reacted", "unreacted", "kept", "replied"]) assert.deepEqual([one(what).message, one(what).status], [asked, "accepted"], what);
  assert.deepEqual([one("invented"), one("notMine"), one("unsentAgain"), one("deleted")], [{ refused: "INVALID_INPUT" }, { refused: "imessage.NOT_OWN_MESSAGE" }, { refused: "imessage.MESSAGE_UNSENT" }, { leftOut: "unsupported" }]);

  // What Bob's device, which is not this bridge, made of it.
  const [reply, edited, unsent] = [one("replied").id, one("edited").message, one("unsent").message];
  assert.deepEqual(heard.map((h) => (h.reaction !== undefined ? [h.message, h.emoji ?? h.reaction, h.added] : h.edit ? [h.message, h.edit] : h.unsend ? [h.unsend, "taken back"] : [h.id, h.text, h.replyTo])), [
    [asked, 0, true], [asked, 0, false], [asked, "🎉", true], [reply, "Yes, at eight.", asked], [edited, "I bring a cake.", null], [edited, "I bring two cakes."],
    [unsent, "Wrong chat", null], [unsent, "taken back"], [one("waiting").id, "Anything else?", null],
  ]);

  // What the application made of Bob: every change at the message it is about, and nothing of its own making among it.
  assert.deepEqual(events.map(({ name, data }) => [name, data.message, data.sender]).slice(0, 4), [
    ["imessage.message.reaction", reply, at("bob")], ["imessage.message.reaction", edited, at("bob")], ["imessage.message.reaction", reply, at("bob")], ["imessage.message.edited", asked, at("bob")],
  ]);
  assert.equal(events[4].name, "imessage.message.unsent");
  const thread = one("thread");
  assert.deepEqual(thread.map((m) => [m.text ?? "(taken back)", m.edited === true, m.replyTo, m.reactions]), [
    ["Are you both coming tonight?", true, undefined, []], ["Yes, at eight.", false, asked, []], ["I bring two cakes.", true, undefined, [`🍰 ${at("bob")}`]], ["(taken back)", false, undefined, []],
    ["Anything else?", false, undefined, []], ["(taken back)", false, undefined, []], ["See you then", false, one("waiting").id, []],
  ]);
  assert.equal((await r.courier("stats", "alice")).peak, 1, "one connection to the courier for everything");
  assert.doesNotMatch(host.log, /local\.test|cake|eight|tonight|🎉/);

  // Whoever writes messages here may not do any of this by that.
  for (const [what, more] of [["react", { reaction: "like" }], ["reply", { text: "no" }], ["edit", { text: "no" }], ["unsend", {}]]) {
    await assert.rejects(host.client("assistant").call(`imessage.messages.${what}`, { account: "support", conversation: at("bob"), message: asked, ...more }, { idempotencyKey: what }), (e) => e.code === "FORBIDDEN", what);
  }
});

test("where nothing of it is offered, the same application goes on writing and reading, and a reply is not sent as something else", { skip }, async (t) => {
  const { r, way, host, asked, account, correspondent, bob } = await scene(t, null);
  const { one } = await consume(t, host, (lines) => bob("message", undefined, { text: "See you then", replyTo: lines.at(-1).waiting.id }));
  assert.deepEqual(one("can"), { react: "unavailable", reply: "unavailable", edit: "unavailable", unsend: "unavailable", delete: "unsupported" });
  for (const what of ["reacted", "replied", "edited", "unsent"]) assert.deepEqual(one(what), { leftOut: "unavailable" }, what);
  assert.deepEqual(one("thread").map((m) => m.text), ["Are you coming tonight?", "I bring a cake.", "Wrong chat", "Anything else?", "See you then"]);

  // It comes, and it goes again while the host runs. Whoever asks regardless is refused by the code that says so.
  const reply = (key) => correspondent().call("imessage.messages.reply", { account: "support", conversation: at("bob"), message: asked, text: "yes" }, { idempotencyKey: key });
  const offered = async (offers, what) => { way.offers = offers; way.drop(); await until(what, async () => { const a = await account(); return a.state === "connected" && a.interactions.reply === what; }); };
  await offered(["reply"], "available");
  assert.deepEqual((await account()).interactions, { react: "unavailable", reply: "available", edit: "unavailable", unsend: "unavailable" });
  assert.equal((await reply("a")).status, "accepted");
  await offered([], "unavailable");
  const sent = async () => (await r.courier("stats", "alice")).commands.filter((c) => c === 100).length;
  const before = await sent();
  await assert.rejects(reply("b"), (e) => e.code === "imessage.NOT_OFFERED");
  assert.equal(await sent(), before);
  assert.equal((await correspondent().call("imessage.messages.send", { account: "support", conversation: at("bob"), text: "as always" }, { idempotencyKey: "c" })).status, "accepted");
});

test("what is done to messages while nothing of ours runs is followed afterwards, once each, and nothing is done twice", { skip }, async (t) => {
  const { r, bridge, host, correspondent, events, asked, bob } = await scene(t);
  const act = (what, input, idempotencyKey) => correspondent().call(`imessage.messages.${what}`, { account: "support", conversation: at("bob"), message: asked, ...input }, { idempotencyKey });
  const reply = await act("reply", { text: "Yes" }, "reply");
  const reacted = await act("react", { reaction: "like" }, "react");
  const edited = await act("edit", { message: reply.id, text: "Yes!" }, "edit");
  await host.kill();
  await bridge.kill();
  await bob("react", reply.id, { reaction: 0 });
  await bob("edit", asked, { text: "Tomorrow?" });
  await bob("unsend", asked);
  await bridgeOf(r, "alice");
  await host.up();
  const about = await until("all three", async () => { const all = (await events()).filter((e) => /\.message\.(reaction|edited|unsent)$/.test(e.event.name)); return all.length === 3 && all; });
  assert.deepEqual(about.map((e) => [e.event.name.split(".").at(-1), e.payload.data.message]), [["reaction", reply.id], ["edited", asked], ["unsent", asked]]);
  assert.equal(about[1].payload.data.text, undefined, "taken back before it was handed over");
  // The host has forgotten what it was asked. The answers are what happened then.
  await until("the account", async () => (await correspondent().call("imessage.accounts.list", {})).items[0].state === "connected");
  assert.deepEqual([await act("reply", { text: "Yes" }, "reply"), await act("react", { reaction: "like" }, "react"), await act("edit", { message: reply.id, text: "Yes!" }, "edit")], [reply, reacted, edited]);
  assert.deepEqual((await r.courier("stats", "alice")).commands.filter((c) => c === 100 || c === 118), [100, 100, 118]);
  await assert.rejects(act("reply", { text: "Still?" }, "late"), (e) => e.code === "imessage.MESSAGE_UNSENT");
});

test("live-interactions.mjs itself, rehearsed: Bob does what it asks", { skip }, async (t) => {
  const r = await rig(t, "alice", "bob");
  const env = { ...process.env, BRIDGE: join(BIN, "bridge"), STATE: r.accounts.alice.dir, RECIPIENT: "bob@local.test", REHEARSAL_COURIER: r.address };
  const child = spawn(process.execPath, [join(import.meta.dirname, "live-interactions.mjs")], { env, stdio: ["pipe", "pipe", "pipe"] });
  let [out, err] = ["", ""];
  child.stdout.on("data", (d) => (out += d));
  child.stderr.on("data", (d) => (err += d));
  const ended = new Promise((done) => child.once("exit", done));
  const when = async (text) => { await until(text, () => err.includes(text) || child.exitCode !== null, 30_000); assert.equal(child.exitCode, null, out + err); };
  const bob = (what, message, more) => r.upstream.group("bob", { what, message, ...pair, ...more });
  const stepped = (n) => until(`step ${n}`, () => out.includes(`"step":"${n}.`));
  await when("Type mailto:alice");
  assert.equal((await r.courier("stats", "bob")).unacked.length, 0, "nothing goes out before it is allowed");
  child.stdin.write("mailto:alice@local.test\n");
  await when("Please ask them to answer");
  await bob("message", undefined, { text: "a private answer" });
  for (const question of ["Is there a heart", "Is the heart gone", "party popper", "shown as an answer", "marked as edited", "to be read any more"]) { await when(question); child.stdin.write("yes\n"); }
  await when("choose a heart");
  const reply = JSON.parse(out.split("\n").find((l) => l.includes('"step":"7.'))).message;
  await bob("react", reply, { reaction: 0 });
  await stepped(11);
  await bob("react", reply, { reaction: 0, remove: true });
  await stepped(12);
  const slip = await bob("message", undefined, { text: "a private slip" });
  await bob("edit", slip, { text: "another private slip" });
  await stepped(13);
  await bob("unsend", slip);
  await when("press Enter");
  await bob("react", reply, { reaction: 0 });
  child.stdin.write("\n");
  const code = await ended;
  t.diagnostic(out);
  assert.equal(code, 0, out + err);
  const steps = out.trim().split("\n").map((l) => JSON.parse(l));
  assert.equal(steps.map((s) => s.step.split(".")[0]).join(" "), "1 2 3 4 5 6 7 8 9 10 11 12 13 14 15 16");
  assert.ok(steps.every((s) => s.ok), out);
  assert.match(steps[0].infrastructure, /NOT Apple/);
  assert.doesNotMatch(out, /private|local\.test/);
});
