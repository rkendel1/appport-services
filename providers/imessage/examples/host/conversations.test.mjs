/**
 * Conversations and groups the whole way, with the real bridge: an application that knows only AppPort
 * (conversations-consumer.mjs), this host, `@appport/imessage`, the bridge, and other people's devices, which run imsg
 * itself. Apple is played by a courier on this machine (bridges/imessage/e2e), so this is NOT evidence about Apple's
 * infrastructure or about what an iPhone makes of it. live-conversations.mjs is for that.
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
const G = "22222222-BBBB-4BBB-8BBB-222222222222";
const at = (name) => (name.startsWith("+") ? `tel:${name}` : `mailto:${name}@local.test`);

/** This host beside the bridges of some accounts. */
async function hostOf(t, r, names, env) {
  const h = await hostAt(join(r.dir, "host"), Object.fromEntries(Object.entries(names).map(([account, name]) => [account, { socket: join(r.accounts[name].dir, "appport/bridge.sock") }])), env);
  h.ready = () => until("the accounts", async () => (await h.client("assistant").call("imessage.accounts.list", {})).items.every((a) => a.state === "connected"));
  t.after(() => h.kill());
  await h.ready();
  return h;
}
const bridgeOf = async (r, name) => { const b = await r.bridge(name, { take: false }); b.client.close(); return b; };

test("an application that knows only AppPort finds conversations and who is in them, writes, changes a group, and hears of it", { skip }, async (t) => {
  const r = await rig(t, "alice", "bob", "carol", "dave", "+15550123");
  await bridgeOf(r, "alice");
  const host = await hostOf(t, r, { support: "alice" });
  const organizer = host.client("organizer");
  await r.upstream.group("bob", { what: "message", text: "hello", people: ["alice", "bob"], to: ["alice"] });
  await r.upstream.group("carol", { what: "message", text: "hello all", group: G, name: "Dinner", people: ["alice", "bob", "carol"] });
  await until("both conversations", async () => (await organizer.call("imessage.conversations.list", { account: "support" })).items.length === 2);
  const heard = Object.fromEntries(await Promise.all(["+15550123", "bob", "dave"].map(async (name) => [name, await r.upstream.hear(name, 45)])));

  const consumer = spawn(process.execPath, [join(import.meta.dirname, "conversations-consumer.mjs"), host.url, host.token("organizer"), "+1 555 0123", "Dave@local.test"], { stdio: ["ignore", "pipe", "inherit"] });
  const ended = new Promise((done) => consumer.once("exit", done));
  let printed = "";
  consumer.stdout.on("data", (d) => (printed += d));
  await until("its group", () => printed.includes('"created"'), 30_000);
  await r.upstream.group("carol", { what: "name", name: "Late dinner", group: G, people: ["alice", "bob", "carol"], to: ["alice"] });
  assert.equal(await ended, 0, printed);
  t.diagnostic(printed);

  const lines = printed.trim().split("\n").map((l) => JSON.parse(l));
  const one = (what) => lines.find((l) => l[what])[what];
  assert.deepEqual(one("capabilities").map((c) => [c.name, c.needs]), [
    ["imessage.conversations.list", ["imessage.conversations.read"]], ["imessage.conversations.get", ["imessage.conversations.read"]], ["imessage.conversations.participants", ["imessage.participants.read"]],
    ["imessage.recipients.resolve", ["imessage.recipients.resolve"]], ["imessage.messages.send", ["imessage.send"]], ["imessage.groups.create", ["imessage.groups.create", "imessage.send"]],
    ["imessage.groups.participants.add", ["imessage.groups.modify"]], ["imessage.groups.participants.remove", ["imessage.groups.modify"]],
  ]);
  assert.deepEqual([one("conversations").coverage, one("conversations").items], ["observed", [{ id: `group:${G}`, kind: "group", name: "Dinner" }, { id: at("bob"), kind: "direct" }]]);
  assert.deepEqual([one("details").kind, one("details").participantCount, one("participants")], ["direct", 1, [{ handle: at("bob"), address: "bob@local.test", kind: "email" }]]);
  assert.deepEqual(one("resolved"), { recipient: "+1 555 0123", handle: "tel:+15550123", reachable: true });
  assert.deepEqual([one("sent").status, one("sent").conversation], ["accepted", "tel:+15550123"]);
  assert.deepEqual([one("group").id, one("group").members], [`group:${G}`, [at("bob"), at("carol")]]);
  assert.deepEqual([one("added"), one("refused"), one("removed")], [
    { status: "accepted", added: [at("dave")], members: [at("bob"), at("carol"), at("dave")] }, { code: "imessage.ALREADY_IN_GROUP" },
    { status: "accepted", removed: [at("dave")], members: [at("bob"), at("carol")] },
  ]);
  const made = one("created").conversation;
  assert.deepEqual([made.kind, made.name, made.participants], ["group", "Just us", [at("dave"), "tel:+15550123"]]);

  const events = lines.filter((l) => l.event).map((l) => l.event);
  assert.deepEqual(events.filter((e) => e.name === "imessage.conversation.members.changed").map((e) => [e.data.conversation.id, e.data.source, e.data.added, e.data.removed]), [[`group:${G}`, "request", [at("dave")], []], [`group:${G}`, "request", [], [at("dave")]]]);
  assert.deepEqual(events.filter((e) => e.name === "imessage.conversation.discovered").map((e) => [e.data.conversation.id, e.data.source]), [["tel:+15550123", "request"], [made.id, "request"]]);
  assert.deepEqual(events.filter((e) => e.name === "imessage.participant.discovered").map((e) => e.data.participant.handle), ["tel:+15550123", at("dave")]);
  const { data } = events.at(-1);
  assert.deepEqual([data.source, data.by, data.previousName, data.conversation.name, data.details.groupId], ["change", at("carol"), "Dinner", "Late dinner", G]);

  // What the other people's devices, which are not this bridge, made of it.
  const fromAlice = (name) => heard[name].filter((h) => h.by === at("alice"));
  await until("the others to have heard", () => fromAlice("+15550123").length === 2 && fromAlice("dave").length === 3 && fromAlice("bob").length === 3);
  assert.deepEqual(fromAlice("+15550123").map((h) => h.text), ["Are you coming tonight?", "A smaller group."]);
  assert.deepEqual(fromAlice("bob").map((h) => [h.group, h.text, h.version, h.to?.length]), [[G, "Someone is joining us.", undefined, undefined], [G, undefined, 1, 4], [G, undefined, 2, 3]]);
  assert.deepEqual(fromAlice("dave").at(-1).group, made.id.slice("group:".length));
  assert.equal((await r.courier("stats", "alice")).peak, 1, "one connection to the courier for everything");
  assert.doesNotMatch(host.log, /local\.test|5550123|dinner|joining|2222/i);

  // The same host's other clients. The one that writes messages does not get a group into its hands by that.
  const refused = (as, name, input, o) => assert.rejects(host.client(as).call(name, { account: "support", ...input }, o), (e) => e.code === "FORBIDDEN", `${as} ${name}`);
  await refused("assistant", "imessage.conversations.list", {});
  await refused("assistant", "imessage.conversations.participants", { conversation: `group:${G}` });
  await refused("assistant", "imessage.groups.create", { participants: [at("bob"), at("dave")], text: "no" }, { idempotencyKey: "a" });
  await refused("assistant", "imessage.groups.participants.add", { conversation: `group:${G}`, participants: [at("dave")] }, { idempotencyKey: "b" });
  await refused("archive", "imessage.conversations.get", { conversation: `group:${G}` });
});

test("a group changed once stays changed once, with everything killed in between, and events of it come under one id", { skip }, async (t) => {
  const r = await rig(t, "alice", "bob", "carol", "dave");
  let alice = await bridgeOf(r, "alice");
  const host = await hostOf(t, r, { support: "alice" });
  await r.upstream.group("carol", { what: "message", text: "hello all", group: G, people: ["alice", "bob", "carol"] });
  const input = { account: "support", conversation: `group:${G}` };
  const members = async () => (await host.client("organizer").call("imessage.conversations.participants", input).catch(() => ({ items: [] }))).items.length;
  await until("the group", async () => (await members()) === 2);
  const add = () => host.client("organizer").call("imessage.groups.participants.add", { ...input, participants: [at("dave")] }, { idempotencyKey: "add-dave" });
  const first = await add();
  await host.kill();
  await alice.kill();
  // While nothing of ours runs, Carol removes Bob.
  await r.upstream.group("carol", { what: "members", group: G, people: ["alice", "bob", "carol", "dave"], now: ["alice", "carol", "dave"], version: 2, to: ["alice"] });
  alice = await bridgeOf(r, "alice");
  await host.up();
  await host.ready();
  assert.deepEqual(await add(), first, "asked again after the host forgot: what happened then, not a second change");
  await until("Bob to be gone", async () => (await members()) === 2);
  assert.equal((await r.courier("stats", "alice")).commands.filter((c) => c === 190).length, 1);
  const changes = async () => (await host.client("archive").call("appport.events.read", { from: "earliest" })).events.filter((e) => e.event.name === "imessage.conversation.members.changed");
  const told = await until("both", async () => { const all = await changes(); return new Set(all.map((e) => e.eventId)).size === 2 && all; });
  assert.deepEqual([...new Map(told.map((e) => [e.eventId, [e.payload.data.source, e.payload.data.added, e.payload.data.removed]])).values()], [["request", [at("dave")], []], ["change", [], [at("bob")]]]);
});

test("two accounts in the same group each have their own view of it", { skip }, async (t) => {
  const r = await rig(t, "alice", "bob", "carol", "dave");
  await bridgeOf(r, "alice");
  await bridgeOf(r, "bob");
  const host = await hostOf(t, r, { support: "alice", sales: "bob" });
  const organizer = host.client("organizer");
  const view = async (account) => (await organizer.call("imessage.conversations.participants", { account, conversation: `group:${G}` }).catch(() => ({ items: [] }))).items.map((p) => p.handle);
  await r.upstream.group("carol", { what: "message", text: "all", group: G, people: ["alice", "bob", "carol"] });
  await until("both", async () => (await view("support")).length === 2 && (await view("sales")).length === 2);
  assert.deepEqual([await view("support"), await view("sales")], [[at("bob"), at("carol")], [at("alice"), at("carol")]]);
  // One changes it, and the other hears of it from Apple's courier, not from here.
  await organizer.call("imessage.groups.participants.add", { account: "support", conversation: `group:${G}`, participants: [at("dave")] }, { idempotencyKey: "k" });
  await until("Bob's account to hear", async () => (await view("sales")).length === 3);
  const sources = (await host.client("archive").call("appport.events.read", { from: "earliest" })).events.filter((e) => e.event.name === "imessage.conversation.members.changed").map((e) => [e.payload.account, e.payload.data.source, e.payload.data.by]);
  assert.deepEqual(sources.sort(), [["sales", "change", at("alice")], ["support", "request", at("alice")]]);
  r.upstream("dave", "bob", "only for sales");
  await until("Dave", async () => (await organizer.call("imessage.conversations.list", { account: "sales", kind: "direct" })).items.length === 1);
  assert.deepEqual((await organizer.call("imessage.conversations.list", { account: "support", kind: "direct" })).items, []);
});

test("live-conversations.mjs itself, rehearsed: Bob, Carol and Dave do what it asks", { skip }, async (t) => {
  const r = await rig(t, "alice", "bob", "carol", "dave");
  const env = { ...process.env, BRIDGE: join(BIN, "bridge"), STATE: r.accounts.alice.dir, RECIPIENT: "bob@local.test", SECOND: "carol@local.test", THIRD: "dave@local.test", REHEARSAL_COURIER: r.address };
  const bob = await r.upstream.hear("bob", 60);
  const child = spawn(process.execPath, [join(import.meta.dirname, "live-conversations.mjs")], { env, stdio: ["pipe", "pipe", "pipe"] });
  let [out, err] = ["", ""];
  child.stdout.on("data", (d) => (out += d));
  child.stderr.on("data", (d) => (err += d));
  const ended = new Promise((done) => child.once("exit", done));
  const when = async (text) => { await until(text, () => err.includes(text) || child.exitCode !== null, 30_000); assert.equal(child.exitCode, null, out + err); };
  await when("Type mailto:alice");
  assert.match(err, /bob@local\.test, carol@local\.test, dave@local\.test/, "it says whom it writes to");
  assert.deepEqual(bob, []);
  child.stdin.write("mailto:alice@local.test\n");
  await when("answer in the new group");
  const group = bob.find((h) => h.name)?.group ?? (await until("the group", () => bob.find((h) => h.name))).group;
  const [three, four] = [["alice", "bob", "carol"], ["alice", "bob", "carol", "dave"]];
  const by = (who, what) => r.upstream.group(who, { group, to: ["alice"], ...what });
  await by("carol", { what: "message", text: "a private answer", people: three });
  await when("in the group on their iPhones");
  child.stdin.write("yes\n");
  await when("give the group another name");
  await by("carol", { what: "name", name: "a private name", people: four });
  await when("gone from the group");
  child.stdin.write("yes\n");
  await when("add the third person");
  await by("carol", { what: "members", people: three, now: four, version: 3 });
  await when("press Enter");
  await by("carol", { what: "name", name: "another", people: four });
  child.stdin.write("\n");
  const code = await ended;
  t.diagnostic(out);
  assert.equal(code, 0, out + err);
  const steps = out.trim().split("\n").map((l) => JSON.parse(l));
  assert.equal(steps.map((s) => s.step.split(".")[0]).join(" "), "1 2 3 4 5 6 7 8 9 10 11 12");
  assert.ok(steps.every((s) => s.ok), out);
  assert.match(steps[0].infrastructure, /NOT Apple/);
  assert.doesNotMatch(out, /private|local\.test/);
});
