// What people's devices say of a message, that it was read, and that someone types, against a courier on this machine:
// evidence about the bridge and imsg, not about Apple. The other people's devices are unmodified imsg (`r.upstream`):
// the receipts and typing here are made by its own functions, and what the bridge sends is read by them.
import assert from "node:assert/strict";
import { existsSync, mkdirSync, readdirSync, readFileSync, renameSync, rmdirSync, rmSync, writeFileSync } from "node:fs";
import { join } from "node:path";
import { describe, test } from "node:test";
import { media, rig, sleep, until } from "./rig.mjs";

const at = (name) => `mailto:${name}@local.test`;
const G = "11111111-AAAA-4AAA-8AAA-111111111111";
const guid = () => crypto.randomUUID().toUpperCase();
const sent = async (r, command, name = "alice") => (await r.courier("stats", name)).commands.filter((c) => c === command).length;
const receipts = (b, of) => b.events.map((e) => e.event).filter((e) => ["delivered", "read"].includes(e.kind) && (!of || e.guid === of));
/** `from` says of a message that it has it, or that it was read. */
const say = (r, from, message, read = false, to = "alice") => r.upstream.group(from, { what: "receipt", message, read, people: [], to: [to] });
const known = (b, message) => b.call({ type: "receipts", guid: message });

/** Alice's bridge; Bob and Carol as devices that say only what a test has them say. */
async function scene(t, ...others) {
  const r = await rig(t, "alice", "bob", "carol", ...others);
  const alice = await r.bridge("alice", { interactions: true, conversations: true, presence: true });
  return { r, alice };
}
const ended = (b) => until("the bridge to end", () => b.child.exitCode !== null);
async function group(alice, r) {
  const { value } = await alice.call({ type: "send", guid: guid(), new: true, to: [at("bob"), at("carol")], text: "to both" });
  return { message: value.guid, group: value.group, id: `group:${value.group}` };
}

describe("what is said of a message", { concurrency: 6 }, () => {
  test("each person's own, once, with its conversation and Apple's time, however many devices say it", async (t) => {
    const { r, alice } = await scene(t, "bob#2");
    const { message, id } = await group(alice, r);
    assert.deepEqual((await known(alice, message)).value.by, {}, "nothing is made up of what was not heard");
    await say(r, "bob", message);
    await until("Bob's", () => receipts(alice).length === 1);
    await say(r, "bob#2", message);
    await say(r, "bob", message);
    await say(r, "bob#2", message, true);
    await say(r, "carol", message);
    await until("all of it", () => receipts(alice).length === 3);
    await say(r, "bob", message, true);
    await sleep(400);
    const told = receipts(alice);
    assert.deepEqual(told.map((e) => [e.kind, e.by, e.guid, e.conversation.id]), [["delivered", at("bob"), message, id], ["read", at("bob"), message, id], ["delivered", at("carol"), message, id]]);
    const { value } = await known(alice, message);
    assert.deepEqual(Object.entries(value.by).map(([who, what]) => [who, Object.keys(what)]), [[at("bob"), ["delivered", "read"]], [at("carol"), ["delivered"]]], "that Bob read it says nothing of Carol");
    assert.deepEqual([value.by[at("bob")].delivered.at, value.by[at("bob")].read.at], [told[0].at, told[1].at], "the first time is kept");
    assert.deepEqual([value.sent.state, value.sent.status, value.sent.to, value.conversation.id], ["accepted", 0, [at("bob"), at("carol")], id]);
    // What is kept says who and when, not what.
    assert.doesNotMatch(readFileSync(join(r.accounts.alice.dir, "appport/receipts", `${message}.json`), "utf8"), /to both/);
  });

  test("in any order, also before the message itself, and without a time that nobody gave", async (t) => {
    const { r, alice } = await scene(t, "alice#2");
    const other = await r.bridge("alice#2");
    const message = guid();
    await r.courier("timeless", "alice", { on: true });
    await say(r, "bob", message, true);
    await until("the first", () => receipts(alice).length === 1);
    assert.equal((await known(alice, message)).error.code, "unknown_message", "a receipt does not make a message known");
    await r.courier("timeless", "alice", { on: false });
    await say(r, "bob", message);
    await other.send("bob", "from the other one", message);
    await until("the message", () => alice.texts().length === 1);
    const { value } = await known(alice, message);
    assert.deepEqual([value.sent, value.sender, value.conversation.id], [null, at("alice"), at("bob")]);
    assert.equal(value.by[at("bob")].read.at, null);
    assert.ok(value.by[at("bob")].read.heard > 0 && value.by[at("bob")].delivered.at > 0);
    assert.deepEqual(receipts(alice).map((e) => [e.kind, e.at === null]), [["read", true], ["delivered", false]]);
  });

  test("another device of the account is no recipient, and may have read what others wrote", async (t) => {
    const { r, alice } = await scene(t, "alice#2");
    const bobs = await r.upstream.group("bob", { what: "message", text: "from Bob", people: ["alice", "bob"], to: ["alice"] });
    await until("it", () => alice.texts().length === 1);
    const mine = (await alice.send("bob", "from Alice")).value.guid;
    await say(r, "alice#2", mine);
    await say(r, "alice#2", bobs, true);
    await until("that it was read", () => receipts(alice, bobs).length === 1);
    assert.deepEqual(receipts(alice).map((e) => [e.kind, e.by, e.guid, e.conversation.id]), [["read", at("alice"), bobs, at("bob")]]);
    assert.deepEqual([(await known(alice, mine)).value.by, Object.keys((await known(alice, bobs)).value.by)], [{}, [at("alice")]]);
  });

  test("a failure is one person's, and neither that nor silence sends anything again", async (t) => {
    const { r, alice } = await scene(t, "bob#2");
    const { message } = await group(alice, r);
    const before = [await sent(r, 100), await sent(r, 96)];
    await r.courier("undeliverable", "alice", { guid: message, from: at("bob"), status: 120 });
    await r.courier("undeliverable", "alice", { guid: message, status: 7 });
    await until("the failure", async () => (await known(alice, message)).value.by[at("bob")]);
    const failed = (await known(alice, message)).value.by;
    assert.deepEqual([Object.keys(failed), failed[at("bob")].failed.status, Object.keys(failed[at("bob")])], [[at("bob")], 120, ["failed"]]);
    await say(r, "bob#2", message);
    await until("his other device", () => receipts(alice).length === 1);
    assert.deepEqual(Object.keys((await known(alice, message)).value.by[at("bob")]).sort(), ["delivered", "failed"]);
    await sleep(1500);
    assert.deepEqual([await sent(r, 100), await sent(r, 96)], before);
    assert.deepEqual(receipts(alice).map((e) => e.by), [at("bob")]);
  });

  test("killed with a receipt on its hands, it tells it after that, once", async (t) => {
    const { r, alice } = await scene(t);
    const { message } = await group(alice, r);
    alice.take = false;
    await say(r, "bob", message);
    await until("it", () => receipts(alice).length === 1);
    await alice.kill();
    await say(r, "bob", message);
    await say(r, "carol", message, true);
    const again = await r.bridge("alice", { conversations: true });
    await until("both", () => receipts(again).length === 2);
    await sleep(400);
    assert.deepEqual(receipts(again).map((e) => [e.kind, e.by]), [["delivered", at("bob")], ["read", at("carol")]]);
    assert.deepEqual(Object.keys((await known(again, message)).value.by), [at("bob"), at("carol")]);
    await until("nothing left", () => r.inbox("alice").length === 0);
  });

  test("if the event cannot be written, nothing says that it was told", async (t) => {
    const { r, alice } = await scene(t);
    const { message } = await group(alice, r);
    await until("nothing left", () => r.inbox("alice").length === 0);
    const inbox = join(r.accounts.alice.dir, "appport/inbox");
    // In the way of every decoded event that could come next, and of no notification as it arrives.
    const blocked = Array.from({ length: 60 }, (_, i) => join(inbox, `${String(i + 1).padStart(20, "0")}.json`));
    for (const path of blocked) mkdirSync(path);
    await say(r, "bob", message);
    await ended(alice);
    assert.match(alice.child.log, /storage/i);
    for (const path of blocked) rmdirSync(path);
    const again = await r.bridge("alice");
    await until("it", () => receipts(again).length === 1);
    assert.deepEqual(Object.keys((await known(again, message)).value.by), [at("bob")]);
  });

  test("if its record cannot be written, the event is not lost, nor told twice", async (t) => {
    const { r, alice } = await scene(t);
    const { message } = await group(alice, r);
    const dir = join(r.accounts.alice.dir, "appport/receipts");
    await until("nothing left", () => r.inbox("alice").length === 0);
    alice.take = false;
    renameSync(dir, `${dir}.away`);
    writeFileSync(dir, "");
    await say(r, "bob", message);
    await ended(alice);
    assert.match(alice.child.log, /storage/i);
    rmSync(dir);
    renameSync(`${dir}.away`, dir);
    // The client takes it before the bridge has got to what it had made it of.
    r.courier.pause(true);
    const again = await r.bridge("alice", { connected: false });
    await until("it", () => receipts(again).length === 1);
    await until("it to be taken", () => !r.inbox("alice").some((f) => f.endsWith(".json")));
    r.courier.pause(false);
    await until("nothing left", () => again.status.connected && r.inbox("alice").length === 0);
    await say(r, "bob", message);
    await sleep(400);
    assert.equal(receipts(again).length, 1);
    assert.deepEqual(Object.keys((await known(again, message)).value.by), [at("bob")]);
  });
});

describe("what the account says", { concurrency: 6 }, () => {
  test("that it read a message only when asked, to its sender and the account's other devices", async (t) => {
    const { r, alice } = await scene(t, "alice#2");
    const other = await r.bridge("alice#2");
    const bobs = await r.upstream.group("bob", { what: "message", text: "to all", group: G, people: ["alice", "bob", "carol"], to: ["alice"] });
    const direct = await r.upstream.group("bob", { what: "message", text: "to Alice", people: ["alice", "bob"], to: ["alice"] });
    await until("both", () => alice.texts().length === 2);
    const [bob, carol] = await Promise.all([r.upstream.hear("bob", 12), r.upstream.hear("carol", 12)]);
    // Everything there is to read is read, and nothing says so to anyone.
    await known(alice, bobs);
    await alice.call({ type: "conversation", id: `group:${G}` });
    await alice.call({ type: "list" });
    await until("it to be taken", () => r.inbox("alice").length === 0);
    await sleep(300);
    assert.equal(await sent(r, 102), 0);

    const read = (message, conversation) => alice.call({ type: "read", conversation, message });
    const done = await read(bobs, `group:${G}`);
    assert.deepEqual([done.ok, done.value.state], [true, "dispatched"], "Apple's answer would not say what it is to");
    await read(direct, at("bob"));
    await until("Bob to hear", () => bob.filter((h) => h.read).length === 2);
    assert.deepEqual(bob.filter((h) => h.read).map((h) => [h.read, h.by]), [[bobs, at("alice")], [direct, at("alice")]]);
    await until("the other device", () => receipts(other).length === 2);
    assert.deepEqual(receipts(other).map((e) => [e.kind, e.by]), [["read", at("alice")], ["read", at("alice")]]);
    assert.deepEqual(carol.filter((h) => h.read), []);
    const mine = (await known(alice, bobs)).value.by[at("alice")].read;
    assert.deepEqual([mine.here, mine.at], [true, null]);
    assert.equal(await sent(r, 102), 2);

    // Refused here: nothing goes out.
    const own = (await alice.send("bob", "mine")).value.guid;
    const code = async (...of) => (await read(...of)).error?.code;
    assert.deepEqual([await code(own, at("bob")), await code(guid(), at("bob")), await code(bobs, at("bob")), await code(direct, at("carol"))], ["own_message", "unknown_message", "unknown_message", "unknown_conversation"]);
    await r.upstream.group("bob", { what: "unsend", message: direct, people: ["alice", "bob"], to: ["alice"] });
    await until("it to be gone", () => alice.events.some((e) => e.event.kind === "unsend"));
    assert.equal(await code(direct, at("bob")), "message_unsent");
    await r.courier("unpublish", "bob", { on: true });
    assert.deepEqual([await code(bobs, `group:${G}`), await sent(r, 102)], ["not_reachable", 2]);
  });

  test("that it types and stops, to everyone in the conversation, and keeps nothing of it", async (t) => {
    const { r, alice } = await scene(t);
    const { group: g, id } = await group(alice, r);
    await alice.send("bob", "hello");
    const [bob, carol] = await Promise.all([r.upstream.hear("bob", 12), r.upstream.hear("carol", 12)]);
    const files = () => readdirSync(join(r.accounts.alice.dir, "appport/sent")).length;
    const before = files();
    const type = (conversation, typing) => alice.call({ type: "typing", conversation, typing });
    for (const [where, typing] of [[id, true], [id, false], [at("bob"), true], [at("bob"), false]]) assert.equal((await type(where, typing)).value.state, "accepted");
    await until("Bob", () => bob.filter((h) => "typing" in h).length === 4);
    await until("Carol", () => carol.filter((h) => "typing" in h).length === 2);
    const told = (heard) => heard.filter((h) => "typing" in h).map((h) => [h.typing, h.group, h.by, h.people]);
    const all = [at("bob"), at("carol"), at("alice")];
    assert.deepEqual(told(bob), [[true, g, at("alice"), all], [false, g, at("alice"), all], [true, null, at("alice"), [at("bob"), at("alice")]], [false, null, at("alice"), [at("bob"), at("alice")]]]);
    assert.deepEqual(told(carol), told(bob).slice(0, 2));
    assert.equal(files(), before);
    assert.equal((await type("group:nobody", true)).error.code, "unknown_conversation");
    assert.equal((await type(id, "yes")).error.code, "invalid");
    await r.courier("unpublish", "carol", { on: true });
    const refused = (await type(id, true)).error;
    assert.deepEqual([refused.code, refused.handles], ["not_reachable", [at("carol")]]);
    assert.equal(bob.filter((h) => "typing" in h).length, 4);
  });

  test("what Apple says of typing is told, and what it does not say is not made up, and nothing is sent again", async (t) => {
    const { r, alice } = await scene(t);
    await alice.send("bob", "hello");
    const type = (typing) => alice.call({ type: "typing", conversation: at("bob"), typing });
    const before = await sent(r, 100);
    await r.courier("confirm_with", "alice", { status: 5032 });
    const refused = (await type(true)).error;
    assert.deepEqual([refused.code, refused.status, await sent(r, 100)], ["rejected", 5032, before + 1]);
    await r.courier("mute_confirm", "alice", { on: true });
    assert.deepEqual([(await type(true)).value.state, await sent(r, 100)], ["dispatched", before + 2]);
    // The later of two counts, whichever Apple answers first: whoever stops is not shown typing after that.
    await r.courier("mute_confirm", "alice", { on: false });
    await r.courier("query_delay", "alice", { ms: 300 });
    const [start, stop] = await Promise.all([type(true), type(false)]);
    assert.deepEqual([start.error?.code, stop.value?.state, await sent(r, 100)], ["superseded", "accepted", before + 3]);
    // Without a connection nothing is kept for later.
    await r.courier("query_delay", "alice", { ms: 5000 });
    const lost = type(true);
    await sleep(100);
    await r.courier("drop", "alice");
    assert.equal((await lost).ok, false);
    await until("the connection", () => alice.status.connected && alice.all.filter((l) => l.type === "status").length >= 2);
    await sleep(500);
    assert.equal(await sent(r, 100), before + 3);
  });
});

describe("that someone types", { concurrency: 6 }, () => {
  const types = (r, from, more = {}) => r.upstream.group(from, { what: "typing", people: ["alice", from], to: ["alice"], ...more });

  test("is told to a client that asked and is there, and is in no inbox", async (t) => {
    const { r, alice } = await scene(t);
    const { message, group: g, id } = await group(alice, r);
    const told = () => alice.typing().map((e) => [e.typing, e.sender, e.conversation.id, e.conversation.direct]);
    // Nothing was ever said between the two. It becomes no conversation by that.
    const started = await types(r, "bob");
    await types(r, "bob", { stop: true });
    await types(r, "carol", { group: g, people: ["alice", "bob", "carol"] });
    await until("three", () => told().length === 3);
    assert.deepEqual(told(), [[true, at("bob"), at("bob"), true], [false, at("bob"), at("bob"), true], [true, at("carol"), id, false]]);
    assert.deepEqual([alice.typing()[0].guid, Math.abs(alice.typing()[0].at - Date.now()) < 30_000], [started, true]);
    assert.equal((await alice.call({ type: "conversation", id: at("bob") })).error.code, "unknown_conversation");
    // No events are made of it, and none of what else happens is taken for it.
    await r.upstream.group("bob", { what: "message", text: "written", people: ["alice", "bob"], to: ["alice"] });
    await say(r, "bob", message, true);
    await until("both", () => alice.texts().length === 1 && receipts(alice).length === 1);
    assert.equal(told().length, 3);
    assert.ok(alice.events.every((e) => e.event.kind !== "typing"));
    assert.deepEqual(r.inbox("alice"), []);
    assert.ok(!readFileSync(join(r.accounts.alice.dir, "appport/inbox/seen"), "utf8").includes(started));
    // Whoever comes later hears of nothing that has passed; who does not ask hears of none.
    const heard = alice.all.length;
    alice.client.close();
    await alice.attach();
    await until("hello", () => alice.all.length > heard);
    await types(r, "bob");
    await sleep(500);
    assert.equal(told().length, 3);
  });

  test("counts only from someone who is in the conversation", async (t) => {
    const { r, alice } = await scene(t, "mallory");
    const { group: g } = await group(alice, r);
    await types(r, "mallory", { group: g, people: ["alice", "bob", "carol", "mallory"] });
    // Several people and no group named: nobody could say where.
    await types(r, "bob", { people: ["alice", "bob", "mallory"] });
    await types(r, "bob");
    await until("Bob", () => alice.typing().length > 0);
    await sleep(300);
    assert.deepEqual(alice.typing().map((e) => [e.sender, e.conversation.id]), [[at("bob"), at("bob")]]);
  });

  test("what was missed comes with the time it was, which tells that it is over", async (t) => {
    const { r, alice } = await scene(t);
    await types(r, "bob");
    const [first] = await until("it", () => alice.typing().length === 1 && alice.typing());
    // The connection breaks. Its client stays, and gets both.
    let away = Date.now();
    await r.courier("drop", "alice");
    await until("it to be gone", () => !alice.status.connected);
    await types(r, "bob", { stop: true });
    await types(r, "bob");
    const [, ...missed] = await until("both", () => alice.typing().length === 3 && alice.typing());
    assert.deepEqual(missed.map((e) => e.typing), [false, true]);
    assert.ok(away <= missed[0].at && missed[0].at < missed[1].at && missed[1].at <= missed[1].heard, JSON.stringify(missed));
    // The bridge is killed. Whoever is there again by then gets them, and perhaps one from before, as it was.
    await alice.kill();
    away = Date.now();
    await types(r, "bob", { stop: true });
    await sleep(1000);
    const again = await r.bridge("alice", { presence: true });
    await until("nothing left", () => r.inbox("alice").length === 0);
    await sleep(300);
    const known = new Map([first, ...missed].map((e) => [e.guid, e.at]));
    for (const e of again.typing()) assert.ok((known.has(e.guid) ? e.at === known.get(e.guid) : e.at >= away) && e.at < Date.now() - 900, JSON.stringify(e));
  });

  test("and receipts do not wait for the transfers beside them", async (t) => {
    const { r, alice } = await scene(t);
    const { message } = await group(alice, r);
    await r.store({ rate: 1 << 20 });
    const files = [1, 2, 3].map(() => alice.sendFiles("bob", [media.image(5 << 20)]));
    await sleep(500);
    // The devices are up already, so that only the bridge is measured.
    const late = [];
    for (let i = 0; i < 4; i += 1) {
      await types(r, i % 2 ? "carol" : "bob", { stop: i > 1 });
      await until("typing", () => alice.typing().length === i + 1);
      late.push(alice.typing()[i].heard - alice.typing()[i].at);
    }
    await say(r, "bob", message);
    await until("the receipt", () => receipts(alice).length === 1);
    const waiting = await Promise.race([Promise.all(files).then(() => "done"), sleep(1).then(() => "still going")]);
    assert.equal(waiting, "still going");
    t.diagnostic(`typing told after ${late.join(", ")} ms, with three transfers going`);
    assert.ok(Math.max(...late) < 1000, String(late));
    assert.ok((await Promise.all(files)).every((f) => f.ok));
  });
});

test("an earlier client gets what it did, and says nothing of what it does not know", async (t) => {
  const r = await rig(t, "alice", "bob");
  const alice = await r.bridge("alice");
  assert.deepEqual(alice.status.acts.slice(0, 4), ["react", "reply", "edit", "unsend"]);
  const { value } = await alice.send("bob", "hi");
  await say(r, "bob", value.guid);
  await r.upstream.group("bob", { what: "typing", people: ["alice", "bob"], to: ["alice"] });
  await until("the receipt", () => receipts(alice).length === 1);
  await sleep(300);
  const [{ kind, guid: of, by }] = receipts(alice);
  assert.deepEqual([kind, of, by, alice.typing().length, await sent(r, 102)], ["delivered", value.guid, at("bob"), 0, 0]);
  assert.ok(existsSync(join(r.accounts.alice.dir, "appport/receipts")));
});
