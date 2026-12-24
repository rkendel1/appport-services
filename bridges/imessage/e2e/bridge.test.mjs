// The bridge against a courier on this machine. Evidence about the bridge, and about imsg's own framing and
// encryption at both ends. It is not evidence about Apple: for that there is live.mjs.
import assert from "node:assert/strict";
import { renameSync, statSync, writeFileSync, rmSync } from "node:fs";
import { join } from "node:path";
import { describe, test } from "node:test";
import { rig, sleep, until } from "./rig.mjs";

describe("the bridge", { concurrency: 6 }, () => {
  test("sends and receives on one connection, and says 'delivered' once the message is safe", async (t) => {
    const r = await rig(t, "alice", "bob");
    const [alice, bob] = await Promise.all([r.bridge("alice"), r.bridge("bob")]);
    assert.equal(alice.status.protocol, "appport.imessage-bridge/1");
    assert.equal(alice.status.account, "mailto:alice@local.test");
    assert.equal(alice.status.registrationNeeded, false);

    const sent = await alice.send("bob", "hello 👋");
    assert.equal(sent.ok, true, JSON.stringify(sent));
    const { event } = await until("the message", () => bob.events[0]);
    assert.equal(event.kind, "message");
    assert.equal(event.text, "hello 👋");
    assert.equal(event.guid, sent.value.guid);
    assert.equal(event.sender, "mailto:alice@local.test");
    assert.deepEqual(event.participants, ["mailto:bob@local.test", "mailto:alice@local.test"]);
    assert.ok(Math.abs(event.at - Date.now()) < 60_000);

    const receipt = await until("the receipt", () => alice.events.find((e) => e.event.kind === "delivered"));
    assert.deepEqual([receipt.event.guid, receipt.event.by], [sent.value.guid, "mailto:bob@local.test"]);
    assert.equal((await bob.send("alice", "hi")).ok, true);
    await until("the answer", () => alice.texts().includes("hi"));
    assert.deepEqual([(await r.courier("stats", "alice")).peak, (await r.courier("stats", "bob")).peak], [1, 1]);
    await until("both inboxes to empty", () => r.inbox("alice").length + r.inbox("bob").length === 0);
  });

  test("loses nothing that arrives while it waits for a lookup, which imsg by itself does", async (t) => {
    const r = await rig(t, "alice", "bob");
    const found = r.probe("alice", "bob");
    assert.deepEqual(found.control.received, ["control"]);
    // imsg by itself: gone from the courier, and never seen.
    assert.deepEqual(found.message_during_lookup, { received: [], left_on_courier: 0 });
    assert.deepEqual(found.message_during_upload, { received: [], left_on_courier: 0 });
    assert.deepEqual([found.sender_lookup_failed.received, found.sender_lookup_failed.received_after_lookup_works, found.sender_lookup_failed.left_on_courier], [[], [], 0]);

    const [alice, bob] = await Promise.all([r.bridge("alice"), r.bridge("bob")]);
    await r.courier("query_delay", "alice", { ms: 1000 });
    const sending = alice.send("bob", "slow");
    for (let i = 0; i < 5; i += 1) await bob.send("alice", `during ${i}`);
    assert.equal((await sending).ok, true);
    await until("all of them", () => alice.texts().length >= 5);
    assert.deepEqual(alice.texts().sort(), [0, 1, 2, 3, 4].map((i) => `during ${i}`));
  });

  test("keeps a message whose sender cannot be looked up, and reads it when that works", async (t) => {
    const r = await rig(t, "alice", "bob");
    const [alice, bob] = await Promise.all([r.bridge("alice"), r.bridge("bob")]);
    await r.courier("unpublish", "bob", { on: true });
    await bob.send("alice", "who am I?");
    await until("the message to be kept", () => r.inbox("alice").some((f) => f.endsWith(".raw")));
    assert.deepEqual(alice.events, []);
    await r.courier("unpublish", "bob", { on: false });
    await until("the message", () => alice.texts().includes("who am I?"));
  });

  test("writes a message down before it acknowledges it", async (t) => {
    const r = await rig(t, "alice", "bob");
    const [alice, bob] = await Promise.all([r.bridge("alice"), r.bridge("bob")]);
    const inbox = join(r.accounts.alice.dir, "appport/inbox");
    // Now it cannot write anything down.
    renameSync(inbox, `${inbox}.away`);
    writeFileSync(inbox, "");
    const before = await r.courier("stats", "alice");
    await bob.send("alice", "nowhere to put this");
    assert.equal(await alice.child.exited, 1);
    const after = await r.courier("stats", "alice");
    assert.equal(after.acked, before.acked, "it was not acknowledged");
    assert.equal(after.unacked.length, 1, "Apple still has it");
    rmSync(inbox);
    renameSync(`${inbox}.away`, inbox);
    const again = await r.bridge("alice");
    await until("the message", () => again.texts().includes("nowhere to put this"));
  });

  test("hands over again what was not taken, and nothing that was, through kills at any moment", async (t) => {
    const r = await rig(t, "alice", "bob");
    const bob = await r.bridge("bob");
    const total = 60;
    const sending = (async () => {
      for (let i = 0; i < total; i += 1) {
        assert.equal((await bob.send("alice", `m${i}`)).ok, true);
        await sleep(15);
      }
    })();
    // What AppPort has: each key once, whatever is repeated.
    const taken = new Map();
    let kills = 0;
    let repeats = 0;
    while (taken.size < total) {
      const alice = await r.bridge("alice", { take: false });
      const end = Date.now() + 100 + Math.random() * 400;
      let i = 0;
      while (Date.now() < end || taken.size === total - 1) {
        for (; i < alice.events.length; i += 1) {
          const { seq, event } = alice.events[i];
          assert.equal(event.kind, "message", JSON.stringify(event));
          if (taken.has(event.key)) repeats += 1;
          taken.set(event.key, event.text);
          if (Math.random() < 0.7) alice.client.send({ type: "ack", seq });
        }
        if (taken.size === total) break;
        await sleep(5);
      }
      await alice.kill();
      kills += 1;
      assert.ok(kills < 200, `only ${taken.size} of ${total}`);
    }
    await sending;
    assert.deepEqual([...taken.values()].sort(), Array.from({ length: total }, (_, i) => `m${i}`).sort());
    assert.ok(kills > 2 && repeats > 0, `${kills} kills, ${repeats} repeats`);
    t.diagnostic(`${total} messages, ${kills} kills, ${repeats} handed over again, none lost`);

    // Taken events do not come back.
    const last = await r.bridge("alice");
    await until("the rest", () => r.inbox("alice").length === 0);
    last.events.length = 0;
    await last.kill();
    const quiet = await r.bridge("alice");
    await sleep(500);
    assert.deepEqual(quiet.events, []);
  });

  test("recognises what Apple sends twice, also after a restart", async (t) => {
    const r = await rig(t, "alice", "bob");
    const bob = await r.bridge("bob");
    // Bob's message waits at the courier, where the test can copy it.
    await bob.send("alice", "once");
    const [payload] = (await r.courier("stats", "alice")).unacked;
    await r.courier("replay", "alice", { payload });
    const alice = await r.bridge("alice");
    await until("both to be acknowledged", async () => (await r.courier("stats", "alice")).unacked.length === 0);
    await until("the message", () => alice.texts().length > 0 && r.inbox("alice").length === 0);
    await r.courier("replay", "alice", { payload });
    await alice.kill();
    const again = await r.bridge("alice");
    await r.courier("replay", "alice", { payload });
    await until("all to be acknowledged", async () => (await r.courier("stats", "alice")).unacked.length === 0);
    await sleep(300);
    assert.deepEqual([...alice.texts(), ...again.texts()], ["once"]);
    assert.deepEqual(again.events, []);
  });

  test("comes back when the connection is lost, with what arrived meanwhile", async (t) => {
    const r = await rig(t, "alice", "bob");
    const [alice, bob] = await Promise.all([r.bridge("alice"), r.bridge("bob")]);
    await r.courier("drop", "alice");
    await until("the bridge to notice", () => alice.status.connected === false);
    const refused = await alice.send("bob", "not now");
    assert.deepEqual([refused.ok, refused.error.code], [false, "not_connected"]);
    await bob.send("alice", "while you were away");
    await until("the message", () => alice.texts().includes("while you were away"));
    assert.equal(alice.status.connected, true);
    assert.equal((await alice.send("bob", "back")).ok, true);
    assert.equal((await r.courier("stats", "alice")).peak, 1);
  });

  test("sends a message once, however often it is asked to", async (t) => {
    const r = await rig(t, "alice", "bob");
    const [alice, bob] = await Promise.all([r.bridge("alice"), r.bridge("bob")]);
    const guid = "AAAAAAAA-1111-4222-8333-444444444444";
    assert.equal((await alice.send("bob", "only once", guid)).ok, true);
    assert.equal((await alice.send("bob", "only once", guid)).ok, true);
    await alice.kill();
    const again = await r.bridge("alice");
    assert.equal((await again.send("bob", "only once", guid)).ok, true);
    assert.equal((await again.send("bob", "another")).ok, true);
    await until("both", () => bob.texts().includes("another"));
    assert.deepEqual(bob.texts(), ["only once", "another"]);
    // Counted where Apple would be: Bob's own bridge would hide a second one.
    assert.equal((await r.courier("stats", "alice")).commands.filter((c) => c === 100).length, 2);
  });

  test("does not claim that an unconfirmed message was sent, and does not send it again", async (t) => {
    const r = await rig(t, "alice", "bob");
    const [alice, bob] = await Promise.all([r.bridge("alice"), r.bridge("bob")]);
    await r.courier("mute_confirm", "alice", { on: true });
    // Without a receipt from Bob either: his bridge is stopped.
    await bob.kill();
    const guid = "BBBBBBBB-1111-4222-8333-444444444444";
    const sent = await alice.send("bob", "hm", guid);
    assert.deepEqual([sent.ok, sent.error.code], [false, "unconfirmed"]);
    const again = await alice.send("bob", "hm", guid);
    assert.deepEqual([again.ok, again.error.code], [false, "unconfirmed"]);
    // Bob comes back and his receipt settles it.
    const back = await r.bridge("bob");
    await until("the message", () => back.texts().length > 0);
    await until("the outcome", async () => (await alice.call({ type: "outcome", guid })).value?.state === "accepted");
    assert.deepEqual(back.texts(), ["hm"]);
  });

  test("does not use a key twice when it is killed right after sending", async (t) => {
    const r = await rig(t, "alice", "bob");
    let [alice, bob] = await Promise.all([r.bridge("alice"), r.bridge("bob")]);
    // Both have written, so the session is settled: until then every message sets one up, and a key used twice would go unnoticed.
    assert.equal((await alice.send("bob", "first")).ok, true);
    await until("the first", () => bob.texts().length === 1);
    assert.equal((await bob.send("alice", "yes?")).ok, true);
    await until("the answer", () => alice.texts().length === 1);
    assert.equal((await alice.send("bob", "second")).ok, true);
    // Taken as well as seen, or it would rightly be handed over again.
    await until("the second", () => bob.texts().length === 2 && r.inbox("bob").length === 0);
    await bob.kill();
    // From here neither Apple's confirmation nor Bob's receipt comes, so nothing but the sending itself makes Alice's bridge save.
    await r.courier("mute_confirm", "alice", { on: true });
    for (const text of ["third", "fourth"]) {
      const { length } = (await r.courier("stats", "bob")).unacked;
      void alice.send("bob", text).catch(() => undefined);
      await until("it to go out", async () => (await r.courier("stats", "bob")).unacked.length > length);
      await sleep(50);
      await alice.kill();
      alice = await r.bridge("alice");
    }
    bob = await r.bridge("bob");
    await until("both", () => bob.events.filter((e) => e.event.kind === "message" || e.event.kind === "unreadable").length === 2, 20_000);
    assert.deepEqual(bob.texts(), ["third", "fourth"], JSON.stringify(bob.events));
  });

  test("looks again and sends once more when a recipient's keys have changed", async (t) => {
    const r = await rig(t, "alice", "bob");
    const [alice, bob] = await Promise.all([r.bridge("alice"), r.bridge("bob")]);
    await alice.send("bob", "first");
    await r.courier("confirm_with", "alice", { status: 5032 });
    assert.equal((await alice.send("bob", "second")).ok, true);
    await until("the message", () => bob.texts().includes("second"));
    await sleep(300);
    assert.deepEqual(bob.texts(), ["first", "second"]);
    assert.equal((await r.courier("stats", "alice")).commands.filter((c) => c === 100).length, 3);
    await r.courier("confirm_with", "alice", { status: 5000 });
    const refused = await alice.send("bob", "third");
    assert.deepEqual([refused.ok, refused.error.code, refused.error.status], [false, "rejected", 5000]);
  });

  test("names what it does not carry, and leaves out typing", async (t) => {
    const r = await rig(t, "alice", "bob");
    const alice = await r.bridge("alice");
    for (const what of ["typing", "reaction", "link", "plain"]) r.upstream("bob", "alice", what);
    await until("the last one", () => alice.texts().includes("plain"));
    assert.deepEqual(alice.events.map(({ event: e }) => [e.kind, e.what ?? e.link?.url ?? e.text]), [["other", "reaction"], ["message", "https://example.com/"], ["message", "plain"]]);
  });

  test("tells who can be reached", async (t) => {
    const r = await rig(t, "alice", "bob");
    const alice = await r.bridge("alice");
    const found = await alice.call({ type: "resolve", handles: ["mailto:bob@local.test", "tel:+15550100"] });
    assert.deepEqual(found.value, [{ handle: "mailto:bob@local.test", devices: 1 }, { handle: "tel:+15550100", devices: 0 }]);
    const guid = crypto.randomUUID();
    const refused = await alice.call({ type: "send", guid, to: ["mailto:bob@local.test", "tel:+15550100"], text: "both?" });
    assert.deepEqual([refused.error.code, refused.error.handles], ["not_reachable", ["tel:+15550100"]]);
    assert.equal((await alice.call({ type: "outcome", guid })).error.code, "unknown_message");
  });

  test("keeps the connection alive, and says when Apple wants the device registered again", async (t) => {
    const r = await rig(t, "alice");
    const alice = await r.bridge("alice", { args: ["--keepalive", "1"] });
    await until("a keepalive", async () => (await r.courier("stats", "alice")).keepalives > 1);
    assert.equal(alice.status.connected, true);
    await r.courier("replay", "alice", { topic: "com.apple.private.ids", payload: Buffer.from('{"c":66}').toString("base64") });
    await until("the notice", () => alice.status.registrationNeeded);
    await alice.kill();
    assert.equal((await r.bridge("alice")).status.registrationNeeded, true);
  });

  test("shares nothing: one bridge per account, one client, private files", async (t) => {
    const r = await rig(t, "alice");
    const alice = await r.bridge("alice");
    const second = r.run("bridge", ["--state", r.accounts.alice.dir, "--courier", r.address]);
    assert.equal(await second.exited, 1);
    assert.match(second.log, /another bridge is using this account/);
    const mode = (p) => (statSync(join(r.accounts.alice.dir, "appport", p)).mode & 0o777).toString(8);
    assert.deepEqual(["", "inbox", "sent", "bridge.sock", "inbox/seen"].map(mode), ["700", "700", "700", "600", "600"]);
    assert.doesNotMatch(alice.child.log, /BEGIN|token|hello/i);
    assert.equal((await alice.call({ type: "dance" })).error.code, "invalid");
  });
});
