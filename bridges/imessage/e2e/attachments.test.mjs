// Attachments through the bridge, against a courier and a content store on this machine. Evidence about the bridge and
// about imsg's formats at both ends. NOT evidence that Apple's store behaves the same: for that there is live.mjs.
import assert from "node:assert/strict";
import { existsSync, mkdirSync, readFileSync, statSync, symlinkSync, utimesSync, writeFileSync } from "node:fs";
import { createInterface } from "node:readline";
import { join } from "node:path";
import { describe, test } from "node:test";
import { media, rig, sha256, sleep, until } from "./rig.mjs";

const MiB = 1 << 20;
const pair = async (t) => {
  const r = await rig(t, "alice", "bob");
  const [alice, bob] = await Promise.all([r.bridge("alice", { attachments: true }), r.bridge("bob", { attachments: true })]);
  return { r, alice, bob };
};
const code = (answer) => answer.error?.code ?? answer;

describe("attachments", { concurrency: 5 }, () => {
  test("an image, a video, a sound and a document go out in one message, with text, and come in whole", async (t) => {
    const { r, alice, bob } = await pair(t);
    const files = [media.image(), media.video(), media.audio(), media.document()];
    const sent = await alice.sendFiles("bob", files, "all of it");
    assert.equal(sent.ok, true, JSON.stringify(sent));
    assert.equal(sent.value.state, "accepted");
    await until("the attachments", () => bob.attachments().length === 4);
    const message = bob.events[0].event;
    assert.deepEqual([message.kind, message.text, message.guid], ["message", "all of it", sent.value.guid], "the message comes first, and does not wait for its attachments");
    assert.deepEqual(message.attachments.map((a) => [a.name, a.mimeType, a.size]), files.map((f) => [f.name, f.mimeType, f.bytes.length]));
    for (const [i, told] of bob.attachments().entries()) {
      assert.deepEqual([told.id, told.guid, told.sender, told.name], [message.attachments[i].id, message.guid, "mailto:alice@local.test", files[i].name]);
      const fetched = await bob.fetch(told.id);
      assert.deepEqual(fetched.value, { file: told.id, size: files[i].bytes.length, sha256: sha256(files[i].bytes) });
      assert.deepEqual(bob.file(told.id), files[i].bytes);
      assert.equal(statSync(join(r.accounts.bob.dir, "appport/bridge.files", told.id)).mode & 0o777, 0o600);
    }
    assert.deepEqual(bob.attachments().map((a) => [a.uti, a.width, a.height]), [["public.png", 640, 480], ["com.apple.quicktime-movie", null, null], ["com.apple.coreaudio-format", null, null], ["com.adobe.pdf", null, null]]);
    // Where the content is and how to open it stays in the bridge.
    const said = JSON.stringify([alice.all, bob.all]) + alice.child.log + bob.child.log;
    const { sealed } = JSON.parse(readFileSync(join(r.accounts.bob.dir, "appport/attachments", `${message.attachments[0].id}.json`)));
    assert.match(sealed.key, /^[0-9a-f]{64}$/);
    for (const secret of [sealed.key, sealed.signature, sealed.url, "M-LOCAL-OWNER"]) assert.ok(!said.toLowerCase().includes(secret.toLowerCase()), secret);
  });

  test("imsg itself can read what the bridge sends, and the bridge what imsg sends", async (t) => {
    const r = await rig(t, "alice", "bob");
    const alice = await r.bridge("alice", { attachments: true });
    const dir = join(r.dir, "taken");
    mkdirSync(dir);
    const bob = r.run("upstream", ["take", r.address, r.accounts.bob.dir, dir, "8"]);
    const lines = [];
    createInterface({ input: bob.stdout }).on("line", (line) => lines.push(line));
    await until("imsg", () => lines.length);
    const files = [media.image(11 * MiB + 5), media.document(77)];
    const sent = await alice.sendFiles("bob", files, "for imsg");
    assert.equal(sent.ok, true, JSON.stringify(sent));
    const got = JSON.parse(await until("imsg to have them", () => lines[1]));
    assert.deepEqual([got.guid, got.text, got.attachments.map((a) => a.name)], [sent.value.guid, "for imsg", files.map((f) => f.name)]);
    files.forEach((f, i) => assert.ok(readFileSync(join(dir, `${got.guid}-${i}`)).equals(f.bytes)));
    bob.kill();
    await bob.exited;

    const file = media.video(6 * MiB + 1);
    writeFileSync(join(r.dir, "clip.mov"), file.bytes);
    const guid = r.upstream.file("bob", "alice", join(r.dir, "clip.mov"), file.mimeType, "from imsg");
    const told = await until("the attachment", () => alice.attachments()[0]);
    assert.deepEqual([told.guid.toUpperCase(), told.name, told.mimeType], [guid.toUpperCase(), "clip.mov", file.mimeType]);
    assert.equal((await alice.fetch(told.id)).value.sha256, sha256(file.bytes));
  });

  test("a large file, whichever way the store wants it, and everything else keeps arriving meanwhile", async (t) => {
    const { r, alice, bob } = await pair(t);
    const file = media.video(24 * MiB + 123);
    // Slow enough that it would take 24 seconds, until it is let go.
    await r.store({ edge: false, token: true, rate: MiB });
    const sending = alice.sendFiles("bob", [file]);
    let done = false;
    sending.then(() => (done = true));
    await until("the upload to begin", async () => (await r.store()).requests.some((q) => q.startsWith("PUT")));
    const waits = [];
    for (let i = 0; i < 5; i += 1) {
      const at = Date.now();
      assert.equal((await bob.send("alice", `up ${i}`)).ok, true);
      await until("a message", () => alice.texts().includes(`up ${i}`));
      waits.push(Date.now() - at);
    }
    assert.equal(done, false, "they came during the upload");
    assert.equal((await alice.send("bob", "a text overtakes it")).ok, true);
    assert.equal(done, false);
    await r.store({ rate: 0 });
    assert.equal((await sending).ok, true, JSON.stringify(await sending));

    const { id } = await until("the attachment", () => bob.attachments()[0]);
    await r.store({ rate: MiB });
    const fetching = bob.fetch(id);
    fetching.then(() => (done = "twice"));
    for (let i = 0; i < 5; i += 1) {
      const at = Date.now();
      await alice.send("bob", `down ${i}`);
      await until("a message", () => bob.texts().includes(`down ${i}`));
      waits.push(Date.now() - at);
    }
    assert.notEqual(done, "twice", "they came during the download");
    await r.store({ rate: 0 });
    assert.equal((await fetching).value.sha256, sha256(file.bytes));
    assert.ok(Math.max(...waits) < 5000, `a message took ${Math.max(...waits)} ms`);
    t.diagnostic(`sent and received during transfers of 24 MiB: ${waits.join(", ")} ms`);
  });

  test("moves three at a time, and the others in their turn", async (t) => {
    const { r, alice, bob } = await pair(t);
    const files = Array.from({ length: 6 }, (_, i) => media.audio(2 * MiB + i));
    assert.equal((await alice.sendFiles("bob", files)).ok, true);
    await until("all", () => bob.attachments().length === 6);
    const gets = async () => (await r.store()).requests.filter((q) => q.startsWith("GET")).length;
    await r.store({ rate: MiB / 4 });
    const all = Promise.all(bob.attachments().map((a) => bob.fetch(a.id)));
    await until("three", async () => (await gets()) >= 3);
    await sleep(500);
    assert.equal(await gets(), 3);
    await r.store({ rate: 0 });
    assert.deepEqual((await all).map((a) => a.value.sha256), files.map((f) => sha256(f.bytes)));
  });

  test("an upload that breaks off is done again, and if it cannot be, nothing was sent and it can be asked for again", async (t) => {
    const { r, alice, bob } = await pair(t);
    const file = media.document(12 * MiB);
    await r.store({ cut_uploads: 1 });
    assert.equal((await alice.sendFiles("bob", [file], "one")).ok, true);
    const puts = (await r.store()).requests.filter((q) => q.startsWith("PUT")).length;
    assert.ok(puts === 3 || puts === 4, `${puts} requests: only what was missing was sent again`);

    await r.store({ cut_uploads: 3 });
    const guid = crypto.randomUUID().toUpperCase();
    const failed = await alice.sendFiles("bob", [media.image(300_000)], "two", guid);
    assert.equal(code(failed), "upload_failed");
    assert.equal(code(await alice.call({ type: "outcome", guid })), "unknown_message", "never handed to Apple");
    assert.equal((await alice.sendFiles("bob", [media.image()], "two", guid)).ok, true);
    // Apple itself says no: that does not get better by asking at once.
    await r.store({ refuse_uploads: 1 });
    assert.equal(code(await alice.sendFiles("bob", [media.image()], "three")), "upload_failed");
    await until("both", () => bob.texts().length === 2);
    assert.deepEqual(bob.texts(), ["one", "two"]);
  });

  test("a download that breaks off goes on where it was, also in another bridge", async (t) => {
    const { r, alice, bob } = await pair(t);
    const file = media.video(25 * MiB);
    assert.equal((await alice.sendFiles("bob", [file])).ok, true);
    const { id } = await until("the attachment", () => bob.attachments()[0]);
    const gets = async () => (await r.store()).requests.filter((q) => q.startsWith("GET")).length;
    // It is in three containers.
    await r.store({ cut_downloads: 1 });
    assert.equal(code(await bob.fetch(id)), "unavailable");
    assert.equal(await gets(), 1);
    assert.ok(!bob.files().includes(id), "nothing that is not whole has its name");
    await r.store({ rate: 8 * MiB });
    const interrupted = bob.fetch(id);
    await until("the second container", async () => (await gets()) >= 3);
    await bob.kill();
    void interrupted;
    await r.store({ rate: 0 });
    const again = await r.bridge("bob", { attachments: true });
    const before = await gets();
    assert.equal((await again.fetch(id)).value.sha256, sha256(file.bytes));
    assert.equal((await gets()) - before, 2, "the first container was there");
    assert.deepEqual(again.files(), [id], "and no parts are left");
  });

  test("what is not what the sender signed is refused, and so is what is too large or gone", async (t) => {
    const { r, alice, bob } = await pair(t);
    await alice.sendFiles("bob", [media.image(200_000)]);
    const { id } = await until("the attachment", () => bob.attachments()[0]);
    await r.store({ corrupt: 1 });
    assert.equal(code(await bob.fetch(id)), "corrupt");
    assert.deepEqual(bob.files(), []);
    assert.equal(code(await bob.fetch(id, 1000)), "too_large");
    await r.store({ refuse_downloads: 1 });
    assert.equal(code(await bob.fetch(id)), "refused");
    await r.store({ expired: true });
    assert.equal(code(await bob.fetch(id)), "unavailable");
    await r.store({ expired: false });
    assert.equal((await bob.fetch(id)).ok, true);
    assert.equal(code(await bob.fetch("0".repeat(32))), "unknown_attachment");
    assert.equal(code(await bob.fetch("../../ids_key")), "unknown_attachment");
  });

  test("asked twice, it transfers and sends once", async (t) => {
    const { r, alice, bob } = await pair(t);
    await r.store({ rate: MiB / 2 });
    const guid = crypto.randomUUID().toUpperCase();
    const first = alice.sendFiles("bob", [media.image(2 * MiB)], "once", guid);
    await until("the upload", async () => (await r.store()).requests.length === 1);
    assert.equal(code(await alice.sendFiles("bob", [media.image(100)], "once", guid)), "in_progress");
    await r.store({ rate: 0 });
    assert.equal((await first).ok, true);
    assert.equal((await alice.sendFiles("bob", [media.image(100)], "once", guid)).value.guid, guid, "what happened then");
    const { id } = await until("the attachment", () => bob.attachments()[0]);
    const [a, b] = await Promise.all([bob.fetch(id), bob.fetch(id)]);
    assert.deepEqual([a.value, a.ok], [b.value, true]);
    assert.deepEqual((await bob.fetch(id)).value, a.value);
    assert.deepEqual((await r.store()).requests.map((q) => q.split(" ")[0]), ["PUT", "GET"]);
    assert.deepEqual(bob.texts(), ["once"]);
  });

  test("killed during an upload it has sent nothing, and says so", async (t) => {
    const { r, alice, bob } = await pair(t);
    await r.store({ rate: 5 * MiB });
    const guid = crypto.randomUUID().toUpperCase();
    void alice.sendFiles("bob", [media.audio(20 * MiB)], "loud", guid);
    await until("the upload", async () => (await r.store()).requests.length > 0);
    await alice.kill();
    const again = await r.bridge("alice", { attachments: true });
    assert.equal(code(await again.call({ type: "outcome", guid })), "unknown_message");
    await r.store({ rate: 0 });
    assert.equal((await again.sendFiles("bob", [media.audio(20 * MiB)], "loud", guid)).ok, true);
    await until("the message", () => bob.texts().length);
    await sleep(300);
    assert.deepEqual(bob.texts(), ["loud"]);
  });

  test("told to stop, it answers, tidies up and ends well", async (t) => {
    const { r, alice, bob } = await pair(t);
    await r.store({ rate: 5 * MiB });
    const sending = alice.sendFiles("bob", [media.audio(20 * MiB)], "loud");
    await until("the upload", async () => (await r.store()).requests.length > 0);
    const at = Date.now();
    alice.child.kill("SIGTERM");
    assert.equal(code(await sending), "not_connected", "nothing was sent");
    assert.equal(await alice.child.exited, 0);
    assert.ok(Date.now() - at < 5000);
    assert.ok(!existsSync(join(r.accounts.alice.dir, "appport/bridge.sock")));
    await r.store({ rate: 0 });
    const again = await r.bridge("alice", { attachments: true });
    assert.equal((await again.send("bob", "back")).ok, true);
    await until("a message", () => bob.texts().length);
    assert.deepEqual(bob.texts(), ["back"]);
  });

  test("sends only files that were put down for it, and are what was said", async (t) => {
    const { r, alice, bob } = await pair(t);
    const good = alice.put(media.image());
    const send = (attachments) => alice.call({ type: "send", guid: crypto.randomUUID(), to: ["mailto:bob@local.test"], text: "", attachments });
    const files = join(r.accounts.alice.dir, "appport/bridge.files");
    symlinkSync(join(r.accounts.alice.dir, "ids_key.der"), join(files, "link"));
    mkdirSync(join(files, "directory"));
    const size = statSync(join(r.accounts.alice.dir, "ids_key.der")).size;
    for (const [why, bad] of Object.entries({
      "a path": { ...good, file: "../../ids_key.der" }, "an absolute path": { ...good, file: join(r.accounts.alice.dir, "ids_key.der") }, "a link": { ...good, file: "link", size },
      "a directory": { ...good, file: "directory" }, "nothing": { ...good, file: "nothing" }, "another size": { ...good, size: 5 }, "a name of two lines": { ...good, name: "a\nb" }, "no name": { ...good, name: "" },
    })) assert.equal(code(await send([bad])), "invalid", why);
    assert.equal(code(await send([])), "invalid", "neither text nor attachments");
    assert.equal(code(await send([{ ...alice.put(media.image()), sha256: "0".repeat(64) }])), "upload_failed", "another content");
    // Nobody can be reached: then nothing is uploaded either.
    await r.courier("unpublish", "bob", { on: true });
    assert.equal(code(await send([good])), "not_reachable");
    assert.deepEqual((await r.store()).requests, []);
    await r.courier("unpublish", "bob", { on: false });
    assert.equal((await send([good])).ok, true);
    assert.ok(!alice.files().includes(good.file), "it does not keep what it no longer needs");
    await until("the message", () => bob.attachments().length === 1);
  });

  test("a client that knows nothing of attachments sees none of this, and one that does gets each until it has it", async (t) => {
    const r = await rig(t, "alice", "bob");
    const alice = await r.bridge("alice");
    let bob = await r.bridge("bob");
    assert.equal((await alice.sendFiles("bob", [media.image()], "look")).ok, true);
    await until("the message", () => bob.texts().includes("look"));
    await sleep(200);
    assert.deepEqual(bob.events.map((e) => e.event.kind), ["message"]);
    await bob.kill();
    bob = await r.bridge("bob", { attachments: true, take: false });
    const told = (await until("the attachment", () => bob.events[0])).event;
    assert.equal(told.kind, "attachment");
    assert.equal((await bob.fetch(told.id)).ok, true);

    // What the client notes is kept, and the file goes when it says that it has it.
    assert.equal((await bob.call({ type: "note", id: told.id, note: "half" })).value.note, "half");
    assert.deepEqual(bob.files(), [told.id]);
    await bob.kill();
    bob = await r.bridge("bob", { attachments: true, take: false });
    assert.equal((await until("it again", () => bob.events[0])).event.key, told.key);
    assert.equal((await bob.call({ type: "attachment", id: told.id })).value.note, "half");
    await bob.call({ type: "note", id: told.id, note: "all", release: true });
    assert.deepEqual(bob.files(), []);
    bob.client.send({ type: "ack", seq: bob.events[0].seq });
    await until("an empty inbox", () => r.inbox("bob").length === 0);

    // Asked for once more, it is offered under another key.
    const { value } = await bob.call({ type: "offer", id: told.id });
    assert.deepEqual([value.sealed, value.note], [undefined, null]);
    const offered = await until("the offer", () => bob.events[1]);
    assert.deepEqual([offered.event.id, offered.event.key === told.key], [told.id, false]);
    await bob.call({ type: "offer", id: told.id });
    assert.equal(r.inbox("bob").length, 1, "the last offer takes the place of the one before");
    assert.equal((await bob.fetch(told.id)).ok, true);

    // Old ones go.
    const own = join(r.accounts.bob.dir, "appport");
    const old = (days) => new Date(Date.now() - days * 86_400_000);
    await bob.kill();
    utimesSync(join(own, "bridge.files", told.id), old(3), old(3));
    utimesSync(join(own, "attachments", `${told.id}.json`), old(31), old(31));
    bob = await r.bridge("bob", { attachments: true });
    assert.deepEqual([bob.files(), bob.events, r.inbox("bob")], [[], [], []]);
    assert.equal(code(await bob.fetch(told.id)), "unknown_attachment");
  });

  test("a message with attachments is not lost, and is told once, when the bridge is killed as it arrives", async (t) => {
    const { r, alice, bob } = await pair(t);
    void bob;
    const total = 12;
    const seen = new Map();
    let kills = 0;
    let running = bob;
    const sending = (async () => { for (let i = 0; i < total; i += 1) { assert.equal((await alice.sendFiles("bob", [media.image(500 + i), media.document(700 + i)], `m${i}`)).ok, true); await sleep(120); } })();
    const fetched = new Map();
    while (fetched.size < total * 2) {
      const mine = running;
      await sleep(150 + Math.random() * 500);
      for (const { event } of mine.events) {
        seen.set(event.key, event.kind);
        if (event.kind === "attachment") { const got = await Promise.race([mine.fetch(event.id), sleep(2000)]); if (got?.ok) fetched.set(event.id, got.value.size); }
      }
      if (fetched.size < total * 2) { await running.kill(); kills += 1; running = await r.bridge("bob", { attachments: true, take: kills % 2 === 0 }); }
      assert.ok(kills < 60);
    }
    await sending;
    assert.equal([...seen.values()].filter((k) => k === "message").length, total);
    assert.equal([...seen.values()].filter((k) => k === "attachment").length, total * 2);
    assert.deepEqual([...fetched.values()].sort((a, b) => a - b), [...Array(total).keys()].flatMap((i) => [500 + i, 700 + i]).sort((a, b) => a - b));
    t.diagnostic(`${total} messages with ${total * 2} attachments, ${kills} kills`);
  });
});
