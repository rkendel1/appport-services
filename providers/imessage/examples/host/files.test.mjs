/**
 * Attachments the whole way, with the real bridge: an application that knows only AppPort (files-consumer.mjs), a host
 * on AppPort Services (files-host.mjs), `@appport/imessage`, the bridge, imsg's own formats, and another person's
 * device. Apple's courier and content store are played on this machine (bridges/imessage/e2e), so this is NOT evidence
 * about Apple's infrastructure. live.mjs is for that.
 *
 * Needs the built bridge (`cargo build` in bridges/imessage/e2e) and built Services (`npm run build` at the root).
 */
import assert from "node:assert/strict";
import { spawn } from "node:child_process";
import { existsSync, writeFileSync } from "node:fs";
import { join } from "node:path";
import { test } from "node:test";
import { BIN, media, rig, sha256, sleep, until } from "../../../../bridges/imessage/e2e/rig.mjs";
import { hostAt } from "./support.mjs";

const skip = existsSync(join(BIN, "bridge")) ? false : `no bridge in ${BIN}`;

async function hostOf(t, r, name, env = {}) {
  const h = await hostAt(join(r.dir, "host"), { support: { socket: join(r.accounts[name].dir, "appport/bridge.sock") } }, { program: "files-host.mjs", env: { RETRY_MS: "[100,300,1000,3000]", ...env } });
  h.ready = () => until("the account", async () => (await h.client("assistant").call("imessage.accounts.list", {})).items[0].state === "connected");
  h.upload = async (as, { name: called, mimeType, bytes }) => (await fetch(`${h.filesUrl}?name=${encodeURIComponent(called)}`, { method: "POST", headers: { authorization: `Bearer ${h.token(as)}`, "content-type": mimeType }, body: bytes })).json();
  h.get = (as, url) => fetch(url, { headers: { authorization: `Bearer ${h.token(as)}` } });
  t.after(() => h.kill());
  await h.ready();
  return h;
}
/** The account's own bridge, which only the host is to talk to. */
const bridgeOf = async (r, name) => { const b = await r.bridge(name, { take: false }); b.client.close(); return b; };

test("an application that knows only AppPort finds attachments, sends one, and gets one back", { skip }, async (t) => {
  const r = await rig(t, "alice", "bob");
  await bridgeOf(r, "alice");
  const bob = await r.bridge("bob", { attachments: true });
  const host = await hostOf(t, r, "alice");
  const [mine, theirs] = [media.document(9 * 1024 * 1024), media.image(300_000)];
  const path = join(r.dir, "offer.pdf");
  writeFileSync(path, mine.bytes);

  const consumer = spawn(process.execPath, [join(import.meta.dirname, "files-consumer.mjs"), host.url, host.filesUrl, host.token("assistant"), "bob@local.test", path, "application/pdf"], { stdio: ["ignore", "pipe", "inherit"] });
  let printed = "";
  consumer.stdout.on("data", (d) => (printed += d));
  const told = await until("the file", () => bob.attachments()[0], 30_000);
  assert.deepEqual([bob.texts(), told.name, told.mimeType], [["Is this the one?"], "offer.pdf", "application/pdf"]);
  assert.equal((await bob.fetch(told.id)).value.sha256, sha256(mine.bytes));
  assert.equal((await bob.sendFiles("alice", [theirs], "No, this one")).ok, true);
  assert.equal(await new Promise((done) => consumer.once("exit", done)), 0);

  t.diagnostic(printed);
  const lines = printed.trim().split("\n").map((l) => JSON.parse(l));
  const one = (what) => lines.find((l) => l[what])[what];
  assert.deepEqual(one("found"), { send: { name: "imessage.messages.send", needs: ["imessage.send"] }, arrived: { name: "imessage.attachment.received", needs: ["imessage.receive"] }, describe: { name: "imessage.attachments.get", needs: ["imessage.receive"] } });
  assert.deepEqual([one("sent").status, one("sent").id], ["accepted", told.guid]);
  const events = lines.filter((l) => l.event).map((l) => l.event);
  assert.ok(events.some((e) => e.name === "imessage.message.delivered" && e.data.message === told.guid), "delivered is not the same as accepted, and says so by itself");
  const [message, attachment] = events.slice(-2);
  assert.deepEqual([message.name, message.data.text, message.data.attachments[0].id], ["imessage.message.received", "No, this one", attachment.data.id]);
  assert.deepEqual([attachment.data.message, attachment.data.status, attachment.data.file.digest], [message.data.id, "stored", `sha256:${sha256(theirs.bytes)}`]);
  assert.deepEqual(one("described"), attachment.data);
  assert.deepEqual([one("fetched").bytes, one("fetched").contentType, one("fetched").disposition], [300_000, "image/png", "attachment; filename*=UTF-8''photo.png"]);
  assert.equal((await r.courier("stats", "alice")).peak, 1, "one connection to the courier for everything");
  assert.doesNotMatch(host.log, /offer|photo|this one|local\.test/);

  // What another client of the host may not do, it may not.
  const file = await host.upload("assistant", mine);
  const send = (as, reference) => host.client(as).call("imessage.messages.send", { account: "support", to: ["bob@local.test"], attachments: [{ file: reference }] }, { idempotencyKey: crypto.randomUUID() });
  await assert.rejects(send("archive", file), (e) => e.code === "FORBIDDEN");
  await assert.rejects(send("colleague", file), (e) => e.code === "NOT_FOUND", "may send, but not this file");
  await assert.rejects(host.client("colleague").call("imessage.attachments.get", { account: "support", id: attachment.data.id }), (e) => e.code === "FORBIDDEN");
  assert.deepEqual(await Promise.all([host.get("archive", attachment.data.file.url), host.get("colleague", attachment.data.file.url), fetch(attachment.data.file.url)].map(async (p) => (await p).status)), [200, 404, 401]);
  await assert.rejects(send("assistant", { ...file, size: 1 }), (e) => e.code === "INVALID_INPUT");
  assert.equal(bob.texts().length, 1);
});

test("through kills of the bridge and the host during transfers, every attachment is stored once, and whole", { skip }, async (t) => {
  const r = await rig(t, "alice", "bob");
  // Slow enough that most kills hit a transfer.
  await r.store({ rate: 12 * 1024 * 1024 });
  const start = () => r.run("bridge", ["--state", r.accounts.alice.dir, "--courier", r.address]);
  let bridge = start();
  const bob = await r.bridge("bob");
  const host = await hostOf(t, r, "alice");
  const total = 8;
  const sent = Array.from({ length: total }, (_, i) => [media.image(4_000_000 + i), media.document(700 + i)]);
  let done = false;
  const sending = (async () => { for (const [i, files] of sent.entries()) { assert.equal((await bob.sendFiles("alice", files, `m${i}`)).ok, true); await sleep(200); } })();
  const kills = { bridge: 0, host: 0 };
  const killing = (async () => {
    while (!done) {
      await sleep(900 + Math.random() * 900);
      if (done) return;
      if (kills.bridge <= kills.host) { bridge.kill("SIGKILL"); await bridge.exited; bridge = start(); kills.bridge += 1; } else { await host.kill(); await host.up(); kills.host += 1; }
    }
  })();
  const seen = new Map();
  let [cursor, repeats] = [undefined, 0];
  const of = (name) => [...seen.values()].filter((e) => e.event.name === name).map((e) => e.payload.data);
  for (const deadline = Date.now() + 60_000; of("imessage.attachment.received").length < total * 2 && Date.now() < deadline; await sleep(50)) {
    try {
      const page = await host.client("archive").call("appport.events.read", cursor ? { cursor } : { from: "earliest" });
      for (const event of page.events) { if (seen.has(event.eventId)) repeats += 1; seen.set(event.eventId, event); }
      cursor = page.cursor;
    } catch { /* the host is being killed */ }
  }
  done = true;
  await Promise.all([sending, killing]);
  await host.ready();
  const attachments = of("imessage.attachment.received");
  assert.deepEqual(of("imessage.message.received").map((m) => m.text).sort(), sent.map((_, i) => `m${i}`));
  assert.deepEqual(attachments.map((a) => a.file.digest).sort(), sent.flat().map((f) => `sha256:${sha256(f.bytes)}`).sort());
  for (const a of attachments) assert.equal(sha256(Buffer.from(await (await host.get("archive", a.file.url)).arrayBuffer())), a.file.digest.slice(7));
  assert.equal(new Set(attachments.map((a) => a.file.id)).size, total * 2);
  assert.deepEqual(of("imessage.attachment.failed"), []);
  assert.ok(kills.bridge > 1 && kills.host > 1, JSON.stringify(kills));
  t.diagnostic(`${total} messages with ${total * 2} attachments (32 MB), bridge killed ${kills.bridge} times and host ${kills.host}, ${repeats} repeated under the same id, none lost`);
});

test("a send that everything was killed under is sent once or not at all, and its sender can find out which", { skip }, async (t) => {
  const r = await rig(t, "alice", "bob");
  let alice = await bridgeOf(r, "alice");
  const bob = await r.bridge("bob", { attachments: true });
  const host = await hostOf(t, r, "alice");
  const image = media.image(6_000_000);
  const file = await host.upload("assistant", image);
  const send = (key) => host.client("assistant").call("imessage.messages.send", { account: "support", to: ["bob@local.test"], text: key, attachments: [{ file }] }, { idempotencyKey: key, timeoutMs: 60_000 });
  await r.store({ rate: 3 * 1024 * 1024 });
  const lost = send("one").catch((error) => error);
  await until("the upload", async () => (await r.store()).requests.length > 0);
  await alice.kill();
  assert.deepEqual([(await lost).code, (await lost).details.reason], ["CONFLICT", "EFFECT_OUTCOME_UNKNOWN"], "it had been handed over, so it is not said to have failed");
  await r.store({ rate: 0 });
  alice = await bridgeOf(r, "alice");
  await host.ready();
  await assert.rejects(send("one"), (e) => e.details.reason === "EFFECT_OUTCOME_UNKNOWN", "nor is it sent again by itself");
  const status = async (key) => (await host.client("assistant").call("imessage.messages.status", { account: "support", idempotencyKey: key })).status;
  assert.equal(await status("one"), "not_sent");
  assert.equal((await send("two")).status, "accepted");
  await host.kill();
  await host.up();
  await host.ready();
  assert.equal((await send("two")).status, "accepted");
  await until("the file", () => bob.attachments().length);
  await sleep(300);
  assert.equal(await status("two"), "accepted");
  assert.deepEqual(bob.texts(), ["two"], "and nothing of the first ever went out");
  assert.equal((await bob.fetch(bob.attachments()[0].id)).value.sha256, sha256(image.bytes));
});

test("live-files.mjs itself, rehearsed: Bob does what it asks of the recipient", { skip }, async (t) => {
  const r = await rig(t, "alice", "bob");
  const bob = await r.bridge("bob", { attachments: true });
  const env = { ...process.env, BRIDGE: join(BIN, "bridge"), STATE: r.accounts.alice.dir, RECIPIENT: "bob@local.test", REHEARSAL_COURIER: r.address };
  const child = spawn(process.execPath, [join(import.meta.dirname, "live-files.mjs")], { env, stdio: ["pipe", "pipe", "pipe"] });
  let [out, err] = ["", ""];
  child.stdout.on("data", (d) => (out += d));
  child.stderr.on("data", (d) => (err += d));
  const ended = new Promise((done) => child.once("exit", done));
  const when = (text) => until(text, () => err.includes(text) || child.exitCode !== null, 30_000);
  await when("Type mailto:alice");
  assert.deepEqual(bob.texts(), []);
  child.stdin.write("mailto:alice@local.test\n");
  await when("Type yes or no");
  const [picture] = bob.attachments();
  assert.equal((await bob.fetch(picture.id)).ok, true);
  assert.deepEqual([picture.mimeType, picture.width, picture.height], ["image/png", 320, 200]);
  child.stdin.write("yes\n");
  await when("answer with a photo");
  await bob.sendFiles("alice", [media.image(), media.audio()], "a private answer");
  const code = await ended;
  t.diagnostic(out);
  assert.equal(code, 0, out + err);
  const steps = out.trim().split("\n").map((l) => JSON.parse(l));
  assert.equal(steps.map((s) => s.step[0]).join(""), "1234556");
  assert.ok(steps.every((s) => s.ok));
  assert.match(steps[0].infrastructure, /NOT Apple/);
  assert.doesNotMatch(out, /private|photo|local\.test/);
});
