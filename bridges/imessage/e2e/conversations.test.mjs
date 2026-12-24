// Conversations and groups, against a courier on this machine: evidence about the bridge and imsg, not about Apple.
// The other people's devices are unmodified imsg (`r.upstream`), or bridges.
import assert from "node:assert/strict";
import { describe, test } from "node:test";
import { rig, sleep, until } from "./rig.mjs";

const at = (name) => (name.startsWith("+") ? `tel:${name}` : `mailto:${name}@local.test`);
const G = "11111111-AAAA-4AAA-8AAA-111111111111";
const everyone = ["alice", "bob", "carol"];
const guid = () => crypto.randomUUID().toUpperCase();

/** Alice's bridge, and a group that Bob has written to. */
async function group(t, names = everyone, extra = [], more = {}) {
  const r = await rig(t, ...names, ...extra);
  const alice = await r.bridge("alice", { conversations: true });
  await r.upstream.group("bob", { what: "message", text: "hi all", group: G, people: names, ...more });
  await until("the group to be told and taken", () => alice.news("discovered").length && r.inbox("alice").length === 0);
  const known = async () => (await alice.call({ type: "conversation", id: `group:${G}` })).value;
  const change = (from, to, id = guid()) => alice.call({ type: "change", guid: id, group: `group:${G}`, from: from.map(at), to: to.map(at) });
  return { r, alice, known, change };
}

/** From here Apple does not answer Alice's lookups, until it is told to. */
async function held(r) {
  const asked = async () => (await r.courier("stats", "alice")).commands.filter((c) => c === 96).length;
  const before = await asked();
  await r.courier("hold", "alice", { on: true });
  return { begun: () => until("a lookup", async () => (await asked()) > before), go: () => r.courier("hold", "alice", { on: false }) };
}

describe("conversations", { concurrency: 6 }, () => {
  test("are known from what comes: two people's by handle, a group by Apple's id", async (t) => {
    const r = await rig(t, "alice", "bob", "carol", "+15550123");
    const alice = await r.bridge("alice", { conversations: true });
    const empty = (await alice.call({ type: "list" })).value;
    assert.deepEqual([empty.items, empty.next, Math.abs(empty.since - Date.now()) < 60_000], [[], null, true]);

    r.upstream("bob", "alice", "by email");
    r.upstream("+15550123", "alice", "by phone");
    await r.upstream.group("carol", { what: "message", text: "to all", group: G, name: "Lunch", people: everyone });
    await until("three conversations", () => alice.news("discovered").length === 3);
    // The message comes first and does not wait for its conversation.
    const kinds = alice.events.map(({ event: e }) => e.what ?? e.kind);
    assert.ok(kinds.indexOf("message") < kinds.indexOf("discovered"));

    const { items } = (await alice.call({ type: "list" })).value;
    assert.deepEqual(items.map((c) => [c.id, c.direct, c.participants, c.name, c.member]), [
      [`group:${G}`, false, [at("bob"), at("carol")], "Lunch", true],
      ["tel:+15550123", true, ["tel:+15550123"], null, true],
      [at("bob"), true, [at("bob")], null, true],
    ]);
    assert.equal(items[0].group, G);
    // Bob was met in his own conversation, so the group brought only Carol.
    assert.deepEqual(alice.news("participant").map((e) => [e.handle, e.conversation.id]), [[at("bob"), at("bob")], ["tel:+15550123", "tel:+15550123"], [at("carol"), `group:${G}`]]);
    for (const e of alice.news()) assert.ok(e.key && e.source === "message" && Math.abs(e.at - Date.now()) < 60_000, JSON.stringify(e));

    // A page at a time, one kind, or those with someone.
    const first = (await alice.call({ type: "list", limit: 2 })).value;
    const second = (await alice.call({ type: "list", limit: 2, after: first.next })).value;
    assert.deepEqual([[...first.items, ...second.items].map((c) => c.id), second.next], [items.map((c) => c.id), null]);
    const ids = async (query) => (await alice.call({ type: "list", ...query })).value.items.map((c) => c.id);
    assert.deepEqual(await ids({ kind: "group" }), [`group:${G}`]);
    assert.deepEqual(await ids({ participant: at("bob") }), [`group:${G}`, at("bob")]);
    assert.equal((await alice.call({ type: "conversation", id: "group:NOBODY" })).error.code, "unknown_conversation");
  });

  test("begin with a message sent, once Apple has taken it and not before", async (t) => {
    const r = await rig(t, "alice", "bob", "carol");
    const alice = await r.bridge("alice", { conversations: true });
    await r.courier("confirm_with", "alice", { status: 5000 });
    assert.equal((await alice.send("bob", "refused")).error.code, "rejected");
    assert.deepEqual((await alice.call({ type: "list" })).value.items, []);
    assert.equal((await alice.send("bob", "hello")).ok, true);
    const { source, by, conversation } = await until("the conversation", () => alice.news("discovered")[0]);
    assert.deepEqual([source, by, conversation.id], ["request", at("alice"), at("bob")]);
  });

  test("a client that does not ask sees what it saw before, and is not kept waiting events", async (t) => {
    const r = await rig(t, ...everyone);
    const alice = await r.bridge("alice", { take: false });
    await r.upstream.group("bob", { what: "message", text: "hi all", group: G, people: everyone });
    await r.upstream.group("bob", { what: "name", name: "Lunch", group: G, people: everyone });
    await until("both", () => alice.events.length === 2);
    assert.deepEqual(alice.events.map(({ event: e }) => [e.kind, e.what]), [["message", undefined], ["other", "group"]]);
    // What it means is followed all the same, and told from the moment that somebody asks.
    assert.equal((await alice.call({ type: "conversation", id: `group:${G}` })).value.name, "Lunch");
    await alice.kill();
    const again = await r.bridge("alice", { conversations: true });
    await r.upstream.group("bob", { what: "name", name: "Dinner", group: G, people: everyone });
    await until("the change", () => again.news("updated").length);
    assert.deepEqual(again.news().map((e) => [e.what, e.previousName]), [["updated", "Lunch"]]);
  });

  test("a group without an id from Apple gets the one that an answer to it has", async (t) => {
    const r = await rig(t, ...everyone);
    const alice = await r.bridge("alice", { conversations: true });
    await r.upstream.group("bob", { what: "message", text: "no id", people: everyone });
    const { conversation } = await until("the group", () => alice.news("discovered")[0]);
    assert.match(conversation.id, /^group:[0-9A-F-]{36}$/);
    const heard = await r.upstream.hear("carol", 5);
    assert.equal((await alice.call({ type: "send", guid: guid(), to: [at("carol"), at("bob")], text: "answer" })).ok, true);
    await until("the answer", () => heard.some((h) => h.text === "answer"));
    assert.equal(`group:${heard.find((h) => h.text === "answer").group}`, conversation.id);
  });
});

describe("what others do to a group", { concurrency: 6 }, () => {
  test("they add, rename, picture, remove, and remove the account", async (t) => {
    const { r, alice, known } = await group(t, everyone, ["dave"]);
    const change = (from, people, now, version, more = {}) => r.upstream.group(from, { what: "members", group: G, people, now, version, to: ["alice"], ...more });
    await change("bob", everyone, [...everyone, "dave"], 1);
    await until("Dave", () => alice.news("members").length === 1);
    await r.upstream.group("dave", { what: "name", name: "Lunch", group: G, people: [...everyone, "dave"], to: ["alice"] });
    await until("the name", () => alice.news("updated").length === 1);
    await r.upstream.group("bob", { what: "photo", group: G, people: [...everyone, "dave"], version: 2, to: ["alice"] });
    await change("carol", [...everyone, "dave"], ["alice", "carol", "dave"], 3);
    await until("Bob to go", () => alice.news("members").length === 2);
    assert.deepEqual((await known()).participants, [at("carol"), at("dave")]);
    await change("carol", ["alice", "carol", "dave"], ["carol", "dave"], 4);
    await until("the account to go", () => alice.news("members").length === 3);
    assert.equal((await known()).member, false);
    for (const request of [{ type: "send", text: "still here?", group: `group:${G}` }, { type: "change", group: `group:${G}`, from: [at("carol"), at("dave")], to: [at("carol")] }])
      assert.equal((await alice.call({ guid: guid(), ...request })).error.code, "not_a_member");
    await change("carol", ["carol", "dave"], ["alice", "carol", "dave"], 5);
    await until("the account to be back", () => alice.news("members").length === 4);
    assert.equal((await known()).member, true);

    assert.deepEqual(alice.news("members").map((e) => [e.by, e.added, e.removed, e.source]), [
      [at("bob"), [at("dave")], [], "change"],
      [at("carol"), [], [at("bob")], "change"],
      [at("carol"), [], [at("alice")], "change"],
      [at("carol"), [at("alice")], [], "change"],
    ]);
    const [renamed] = alice.news("updated");
    assert.deepEqual([renamed.by, renamed.changed, renamed.previousName, renamed.conversation.name], [at("dave"), ["name"], null, "Lunch"]);
    assert.deepEqual(alice.news("participant").map((e) => e.handle), [at("bob"), at("carol"), at("dave")]);
  });

  test("a change from someone who is not in it, or older than what is known, changes nothing", async (t) => {
    const { r, alice, known } = await group(t, everyone, ["mallory"], { version: 7 });
    const before = await known();
    const told = () => alice.events.filter((e) => e.event.what === "group").length;
    await r.upstream.group("mallory", { what: "members", group: G, people: everyone, now: ["alice", "mallory"], version: 8, to: ["alice"] });
    await r.upstream.group("mallory", { what: "name", name: "Mine", group: G, people: everyone, to: ["alice"] });
    await r.upstream.group("bob", { what: "members", group: G, people: everyone, now: ["alice", "bob"], version: 6, to: ["alice"] });
    await r.upstream.group("bob", { what: "members", people: everyone, now: ["alice", "bob"], version: 9, to: ["alice"] });
    await until("all four to be named", () => told() === 4);
    // Nor by writing to it. The message is told as what it is, with who it says is there.
    await r.upstream.group("mallory", { what: "message", text: "let me in", name: "Mine", group: G, people: ["alice", "mallory", "bob"], to: ["alice"] });
    await until("the message", () => alice.texts().includes("let me in"));
    await r.upstream.group("mallory", { what: "message", text: "just us", group: G, people: ["alice", "mallory"], to: ["alice"] });
    await until("the other message", () => alice.texts().includes("just us"));
    assert.equal(alice.events.at(-3).event.direct, true, "a message to one person is no message to a group they are not in");
    const { last, ...after } = await known();
    assert.deepEqual({ ...after, last: before.last }, before);
    assert.ok(last >= before.last);
    assert.deepEqual([alice.news("members"), alice.news("updated")], [[], []]);
  });

  test("a change that was missed is caught up with from what its members write, but not from one who has not heard of it", async (t) => {
    const { r, alice, known } = await group(t, everyone, ["dave"]);
    // Nobody told Alice of Dave.
    await r.upstream.group("carol", { what: "message", text: "welcome Dave", group: G, people: [...everyone, "dave"], to: ["alice"] });
    await until("Dave", () => alice.news("members").length === 1);
    assert.deepEqual(alice.news("members").map((e) => [e.source, e.added]), [["message", [at("dave")]]]);
    await r.upstream.group("bob", { what: "members", group: G, people: [...everyone, "dave"], now: everyone, version: 1, to: ["alice"] });
    await until("Dave to go", () => alice.news("members").length === 2);
    await r.upstream.group("carol", { what: "message", text: "Dave, too?", name: "Old", group: G, people: [...everyone, "dave"], to: ["alice"] });
    await until("the message", () => alice.texts().includes("Dave, too?"));
    assert.deepEqual([(await known()).participants, alice.news("members").length, alice.news("updated").length], [[at("bob"), at("carol")], 2, 0]);
  });

  test("the owner's other device counts as the account", async (t) => {
    const { r, alice, known } = await group(t, everyone, ["alice#2"]);
    await r.upstream.group("alice#2", { what: "name", name: "Ours", group: G, people: everyone, to: ["alice"] });
    const [event] = await until("the name", () => alice.news("updated").length && alice.news("updated"));
    assert.deepEqual([event.by, (await known()).name], [at("alice"), "Ours"]);
  });

  test("changes while the bridge is away, or cut off, are followed afterwards, and a repeated one once", async (t) => {
    const { r, alice } = await group(t, everyone, ["dave"]);
    await alice.kill();
    await r.upstream.group("bob", { what: "members", group: G, people: everyone, now: [...everyone, "dave"], version: 1, to: ["alice"] });
    const [payload] = (await r.courier("stats", "alice")).unacked;
    await r.courier("replay", "alice", { payload });
    const again = await r.bridge("alice", { conversations: true });
    await until("Dave", () => again.news("members").length);
    await r.courier("drop", "alice");
    await until("the bridge to notice", () => again.status.connected === false);
    await r.upstream.group("bob", { what: "name", name: "Four", group: G, people: [...everyone, "dave"], to: ["alice"] });
    await until("the name", () => again.news("updated").length);
    await r.courier("replay", "alice", { payload });
    await until("the repeat to be acknowledged", async () => (await r.courier("stats", "alice")).unacked.length === 0);
    await sleep(200);
    assert.deepEqual(again.events.map((e) => e.event.what), ["members", "participant", "updated"]);
    const { value } = await again.call({ type: "conversation", id: `group:${G}` });
    assert.deepEqual([value.participants, value.name], [[at("bob"), at("carol"), at("dave")], "Four"]);
  });
});

describe("what the account does to a group", { concurrency: 6 }, () => {
  test("writes to it by its id, whoever is in it, under its name", async (t) => {
    const { r, alice } = await group(t, everyone, ["dave"], { name: "Lunch" });
    const bob = await r.upstream.hear("bob", 20);
    const send = (more) => alice.call({ type: "send", guid: guid(), ...more });
    assert.equal((await send({ group: `group:${G}`, text: "by id" })).ok, true);
    assert.equal((await send({ to: [at("bob"), at("carol")], text: "by people" })).ok, true);
    await until("both", () => bob.length === 2);
    assert.deepEqual(bob.map((h) => [h.text, h.group, h.name, h.people]), ["by id", "by people"].map((text) => [text, G, "Lunch", [at("bob"), at("carol"), at("alice")]]));

    // Dave comes. "Bob and Carol" are not that group any more, and Dave must not miss half of it.
    await r.upstream.group("carol", { what: "members", group: G, people: everyone, now: [...everyone, "dave"], version: 1, to: ["alice"] });
    await until("Dave", () => alice.news("members").length);
    await send({ group: `group:${G}`, text: "to four" });
    await send({ to: [at("bob"), at("carol")], text: "to three" });
    await until("both", () => bob.length === 4);
    assert.deepEqual([bob[2].group, bob[2].people.length, bob[3].group === G, bob[3].people.length], [G, 4, false, 3]);
    assert.equal((await send({ group: "group:NOBODY", text: "?" })).error.code, "unknown_conversation");
  });

  test("makes a new one, also of people who have one", async (t) => {
    const { r, alice } = await group(t);
    const bob = await r.upstream.hear("bob", 20);
    const id = guid();
    const make = () => alice.call({ type: "send", guid: id, to: [at("bob"), at("carol")], text: "a new one", new: true, name: "Planning" });
    const made = await make();
    assert.equal(made.ok, true, JSON.stringify(made));
    assert.notEqual(made.value.group, G);
    assert.deepEqual((await make()).value.group, made.value.group, "asked again, it is the same");
    await until("it", () => bob.length);
    assert.deepEqual([bob[0].group, bob[0].name], [made.value.group, "Planning"]);
    await sleep(200);
    assert.equal(bob.length, 1);
    const { conversation, source } = await until("the event", () => alice.news("discovered")[1]);
    assert.deepEqual([conversation.id, conversation.name, source], [`group:${made.value.group}`, "Planning", "request"]);
  });

  test("adds and removes people: everyone hears who, Apple's answer decides, and it is asked once", async (t) => {
    const { r, alice, known, change } = await group(t, everyone, ["dave"], { name: "Lunch" });
    const [bob, dave] = await Promise.all([r.upstream.hear("bob", 20), r.upstream.hear("dave", 20)]);
    const id = guid();
    const added = await change(["bob", "carol"], ["bob", "carol", "dave"], id);
    assert.equal(added.ok, true, JSON.stringify(added));
    assert.equal((await change(["bob", "carol"], ["bob", "carol", "dave"], id)).ok, true);
    await until("both to hear", () => bob.length && dave.length);
    const bare = (...names) => names.map((n) => at(n).slice(7));
    const said = { from: bare("bob", "carol", "alice"), to: bare("bob", "carol", "dave", "alice"), version: 1, name: "Lunch", group: G, by: at("alice") };
    assert.deepEqual([bob[0], dave[0]], [said, said]);
    assert.deepEqual((await known()).participants, [at("bob"), at("carol"), at("dave")]);
    assert.equal((await change(["bob", "carol", "dave"], ["bob", "dave"])).ok, true);
    await until("the second", () => bob.length === 2);
    assert.deepEqual([bob[1].to, bob[1].version], [bare("bob", "dave", "alice"), 2]);
    await until("both events", () => alice.news("members").length === 2);
    assert.deepEqual(alice.news("members").map((e) => [e.source, e.by, e.added, e.removed]), [["request", at("alice"), [at("dave")], []], ["request", at("alice"), [], [at("carol")]]]);
    assert.equal((await r.courier("stats", "alice")).commands.filter((c) => c === 190).length, 2);
  });

  test("says why a change was not made, and nothing has changed then", async (t) => {
    const { r, alice, known, change } = await group(t, everyone, ["dave"]);
    const before = await known();
    const why = async (sent) => (await sent).error.code;
    const nobody = await alice.call({ type: "change", guid: guid(), group: `group:${G}`, from: [at("bob"), at("carol")], to: [at("bob"), at("carol"), "tel:+15550199"] });
    assert.deepEqual([nobody.error.code, nobody.error.handles], ["not_reachable", ["tel:+15550199"]]);
    assert.equal(await why(change(["bob"], ["bob", "dave"])), "changed");
    assert.equal(await why(change(["bob", "carol"], ["bob", "carol"])), "invalid");
    assert.equal(await why(alice.call({ type: "change", guid: guid(), group: at("bob"), from: [at("bob")], to: [at("bob"), at("dave")] })), "unknown_conversation");
    const looking = await held(r);
    const [one, two] = [change(["bob", "carol"], ["bob", "carol", "dave"]), change(["bob", "carol"], ["bob"])];
    assert.equal(await why(two), "busy");
    await looking.begun();
    // Somebody else is faster.
    await r.upstream.group("carol", { what: "members", group: G, people: everyone, now: ["alice", "carol"], version: 1, to: ["alice"] });
    await until("their change", () => alice.news("members").length);
    await looking.go();
    assert.equal(await why(one), "changed");
    await r.courier("confirm_with", "alice", { status: 5000 });
    const { participants } = await known();
    assert.deepEqual(participants, [at("carol")]);
    assert.equal(await why(change(["carol"], ["carol", "dave"])), "rejected");
    assert.deepEqual((await known()).participants, participants);
    assert.equal(before.participants.length, 2);
    assert.deepEqual(alice.news("members").map((e) => e.source), ["change"]);
  });

  test("a change that Apple did not answer is not claimed, and is followed when the answer comes after all", async (t) => {
    const { r, alice, change } = await group(t, everyone, ["dave"]);
    await r.courier("mute_confirm", "alice", { on: true });
    const id = guid();
    void change(["bob", "carol"], ["bob", "carol", "dave"], id);
    // The id that Apple's answer names is imsg's, not ours: what the test's Apple took shows it.
    const [payload] = await until("it to go out", async () => { const { unacked } = await r.courier("stats", "dave"); return unacked.length ? unacked : null; });
    await sleep(50);
    await alice.kill();
    const again = await r.bridge("alice", { conversations: true });
    assert.equal((await again.call({ type: "outcome", guid: id })).value.state, "unconfirmed");
    assert.equal((await again.call({ type: "change", guid: id, group: `group:${G}`, from: [at("bob"), at("carol")], to: [at("bob"), at("carol"), at("dave")] })).error.code, "unconfirmed");
    assert.equal((await r.courier("stats", "alice")).commands.filter((c) => c === 190).length, 1, "it is not sent again");
    const members = async () => (await again.call({ type: "conversation", id: `group:${G}` })).value.participants.length;
    assert.equal(await members(), 2);
    await r.courier("confirm_late", "alice", { payload });
    await until("the answer to count", async () => (await members()) === 3);
    assert.deepEqual(again.news("members").map((e) => [e.source, e.added]), [["request", [at("dave")]]]);
  });

  test("a message goes to who is in the group when it goes out", async (t) => {
    const { r, alice } = await group(t, everyone, ["dave"]);
    const [carol, dave] = await Promise.all([r.upstream.hear("carol", 20), r.upstream.hear("dave", 20)]);
    const looking = await held(r);
    const sending = alice.call({ type: "send", guid: guid(), group: `group:${G}`, text: "secret from Carol" });
    await looking.begun();
    await r.upstream.group("bob", { what: "members", group: G, people: everyone, now: ["alice", "bob", "dave"], version: 1, to: ["alice"] });
    await until("the change", () => alice.news("members").length);
    await looking.go();
    assert.equal((await sending).ok, true);
    await until("Dave to have it", () => dave.length);
    await until("Carol to have what came before", () => carol.length);
    assert.deepEqual(dave[0].people, [at("bob"), at("dave"), at("alice")]);
    await sleep(200);
    assert.deepEqual(carol.map((h) => h.text), ["hi all"]);
  });

  test("messages keep coming while groups are asked for, written to and changed", async (t) => {
    const { r, alice, change } = await group(t, everyone, ["dave"]);
    const bob = await r.bridge("bob");
    await r.courier("query_delay", "alice", { ms: 500 });
    const started = Date.now();
    const work = Promise.all([change(["bob", "carol"], ["bob", "carol", "dave"]), alice.call({ type: "send", guid: guid(), group: `group:${G}`, text: "x" }), ...Array.from({ length: 50 }, () => alice.call({ type: "list" }))]);
    for (let i = 0; i < 5; i += 1) await bob.send("alice", `m${i}`);
    await until("all of them", () => alice.texts().filter((x) => /^m\d/.test(x)).length === 5);
    assert.ok(Date.now() - started < 5000);
    assert.ok((await work).every((a) => a.ok), JSON.stringify(await work));
  });

  test("loses no change and tells none twice under another name through kills at any moment", async (t) => {
    const { r, alice } = await group(t, everyone, ["dave"]);
    await alice.kill();
    const total = 24;
    const all = [...everyone, "dave"];
    let done = false;
    const changing = (async () => {
      for (let i = 1; i <= total; i += 1) {
        const joins = i % 2 === 1;
        await r.upstream.group("bob", { what: "members", group: G, people: joins ? everyone : all, now: joins ? all : everyone, version: i, to: ["alice"] });
        await sleep(20);
      }
      done = true;
    })();
    const taken = new Map();
    let kills = 0;
    while (!done || [...taken.values()].filter((w) => w === "members").length < total) {
      const b = await r.bridge("alice", { take: false, conversations: true });
      const end = Date.now() + 80 + Math.random() * 250;
      for (let i = 0; Date.now() < end; await sleep(5)) {
        for (; i < b.events.length; i += 1) {
          const { seq, event } = b.events[i];
          taken.set(event.key, event.what);
          if (Math.random() < 0.7) b.client.send({ type: "ack", seq });
        }
      }
      await b.kill();
      kills += 1;
      assert.ok(kills < 120, `only ${taken.size}`);
    }
    await changing;
    assert.deepEqual([...taken.values()].sort(), [...Array(total).fill("members"), "participant"].sort());
    assert.ok(kills > 2);
    t.diagnostic(`${total} changes, ${kills} kills, none lost`);
    const last = await r.bridge("alice", { conversations: true });
    assert.equal((await last.call({ type: "conversation", id: `group:${G}` })).value.participants.length, 2);
  });
});
