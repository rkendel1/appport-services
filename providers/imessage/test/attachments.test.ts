/** Attachments through the provider, against a stand-in for the bridge and files in memory. No evidence about iMessage itself. */
import { test, type TestContext } from "node:test";
import assert from "node:assert/strict";
import { createHash, randomBytes } from "node:crypto";
import { writeFileSync } from "node:fs";
import { join } from "node:path";
import { getIntegration, lintIntegration } from "@appport/protocol";
import { providerConformance } from "@appport/testing/providers";
import { eventSchemaOf, imessageProvider, type AttachmentConfiguration, type ImessageEvent } from "../src/index.js";
import { recognise, safeName } from "../src/attachments.js";
import { FakeBridge } from "./support/bridge.js";
import { MemoryFiles } from "./support/files.js";
import { host, Refused, until } from "./support/host.js";

const file = (size: number, hex: string) => { const bytes = randomBytes(size); bytes.set(Buffer.from(hex, "hex")); return bytes; };
const PNG = "89504e470d0a1a0a", JPEG = "ffd8ffe000104a46", MOV = "0000001466747970717420200000", CAF = "6361666600010000", PDF = "255044462d312e37";
const sha256 = (bytes: Buffer) => createHash("sha256").update(bytes).digest("hex");
const code = (expected: string, reason?: string) => (e: unknown) => e instanceof Refused && e.code === expected && (reason === undefined || e.details["reason"] === reason) ;

interface More { tenant?: string; limits?: AttachmentConfiguration["attachments"]; retryMs?: number[]; bridge?: FakeBridge; files?: MemoryFiles }
async function scene(t: TestContext, more: More = {}) {
  const bridge = more.bridge ?? await new FakeBridge().up();
  const files = more.files ?? new MemoryFiles();
  const h = await host({ support: { socket: bridge.socket, ...(more.tenant ? { tenant: more.tenant } : {}) } }, { storage: files, retryMs: more.retryMs ?? [10, 10], limits: more.limits });
  t.after(async () => { await h.close(); await bridge.leave(); });
  const o = more.tenant ? { tenant: more.tenant } : {};
  await until("the bridge", async () => (await h.call("imessage.accounts.list", {}, o)).items[0].handle);
  let cursor: string | undefined;
  /** Everything there is up to `n` events, not confirmed as stored until `take`. */
  const events = (n: number) => until(`${n} events`, async () => {
    const page = await h.call("imessage.events.read", { ...(cursor ? { cursor } : {}), waitMs: 200 }, o);
    return page.events.length >= n && page;
  });
  const take = async (n: number) => { const page = await events(n); cursor = page.cursor; await h.call("imessage.events.read", { cursor }, o); return page.events; };
  const send = (attachments: unknown[], more: object = {}, key: string = crypto.randomUUID(), timeoutMs?: number) => h.call("imessage.messages.send", { account: "support", to: ["+15550100100"], attachments, ...more }, { key, ...o, ...(timeoutMs ? { timeoutMs } : {}) });
  return { bridge, files, h, events, take, send, get: (id: string) => h.call("imessage.attachments.get", { account: "support", id }, o), download: (id: string, waitMs = 5000) => h.call("imessage.attachments.download", { account: "support", id, waitMs }, o) };
}

test("without a storage nothing of attachments is offered; with one it is, for whoever may", async () => {
  const provider = imessageProvider({ storage: new MemoryFiles() });
  assert.deepEqual((await providerConformance(provider, { config: { accounts: {} } })).failures, []);
  const h = await host({}, { storage: new MemoryFiles() });
  const manifest = h.application.manifest() as any;
  assert.ok(getIntegration(manifest));
  assert.deepEqual(lintIntegration(manifest).filter((l: any) => !/declares no state verification/.test(l.message)), []);
  const found = Object.fromEntries(manifest.capabilities.map((c: any) => [c.name, c]));
  assert.deepEqual(["get", "download"].map((n) => found[`imessage.attachments.${n}`].authorization), [["imessage.receive"], ["imessage.receive"]]);
  assert.deepEqual(found["imessage.messages.send"].inputSchema.required, ["account"]);
  assert.equal(found["imessage.messages.send"].inputSchema.properties.attachments.items.properties.file.title, "BlobRef", "AppPort's own way to refer to bytes");
  assert.ok(manifest.events.some((e: any) => e.name === "imessage.attachment.received"));
  assert.doesNotMatch(JSON.stringify(manifest), /imsg|rust|socket|apns|courier|madrid|bridge|mmcs/i);
  await h.close();
});

test("an image, a video, a sound and a document arrive: the message at once, each content when it is stored", async (t) => {
  const s = await scene(t);
  const contents = [file(2500, PNG), file(3000, MOV), file(1200, CAF), file(999, PDF)];
  let go = () => {};
  const gate = new Promise<void>((r) => (go = r));
  s.bridge.onFetch = async () => { await gate; return undefined; };
  const ids = s.bridge.messageWith("M1", "\uFFFC\uFFFC\uFFFC\uFFFCsee these", [
    { name: "photo.png", mimeType: "image/png", content: contents[0]! }, { name: "clip.mov", mimeType: "video/quicktime", content: contents[1]! },
    { name: "Audio Message.caf", mimeType: "audio/x-caf", content: contents[2]!, voice: true }, { name: "../../etc/Terms & \"so\".pdf", mimeType: "application/pdf", content: contents[3]! }
  ]);
  const [message] = (await s.events(1)).events;
  assert.deepEqual([message.type, message.data.text, message.data.attachments.map((a: any) => a.id)], ["message.received", "see these", ids]);
  assert.deepEqual(message.data.attachments[3], { id: ids[3], name: "Terms & \"so\".pdf", mimeType: "application/pdf", size: 999 });
  assert.equal((await s.get(ids[0]!)).status, "transferring");
  assert.equal((await s.get(ids[3]!)).status, "waiting", "two at a time");
  s.bridge.message("M2", "a text while they are fetched");
  assert.equal((await s.events(2)).events[1].data.text, "a text while they are fetched");
  go();

  const events = (await s.events(6)).events.slice(2);
  assert.deepEqual(new Set(events.map((e: any) => e.type)), new Set(["attachment.received"]));
  for (const [i, content] of contents.entries()) {
    const { data, account } = events.find((e: any) => e.data.id === ids[i]);
    const kept = s.files.kept.get(data.file.id)!;
    assert.ok(kept.bytes.equals(content));
    assert.equal(account, "support");
    assert.deepEqual(data, {
      id: ids[i], message: "M1", conversation: { id: "tel:+15550100", kind: "direct", participants: ["tel:+15550100"] }, sender: "tel:+15550100", at: "2025-10-09T08:53:20.000Z",
      name: ["photo.png", "clip.mov", "Audio Message.caf", "Terms & \"so\".pdf"][i], mimeType: kept.contentType, size: content.length, sha256: sha256(content), status: "stored",
      file: { type: "blob", id: data.file.id, size: content.length, contentType: kept.contentType, digest: `sha256:${sha256(content)}`, url: `https://files.example.test/${data.file.id}` },
      details: { uti: "public.data", voice: i === 2, sticker: false }
    });
    assert.deepEqual([kept.owner, kept.name, kept.metadata!["message"]], ["imessage:support", data.name, "M1"]);
    assert.deepEqual(await s.get(ids[i]!), data);
    assert.deepEqual(eventSchemaOf("attachment.received").validate(events.find((e: any) => e.data.id === ids[i])).ok, true);
  }
  assert.ok(JSON.stringify(events).length < 8000, "an event refers to the content and does not hold it");
  assert.deepEqual(s.bridge.leftFiles(), []);
  assert.equal(s.bridge.inbox.size, 6, "the bridge keeps each until the application has said that it stored it");
  await s.take(6);
  await until("the release", () => s.bridge.inbox.size === 0);
  assert.doesNotMatch(s.h.log.join("\n"), /photo|clip|Terms|see these|5550100/, "names and people stay out of the log");
});

test("a transfer that is interrupted goes on; one that cannot be done is told, can be asked for again, and never costs the message", async (t) => {
  const s = await scene(t);
  let failures = 2;
  s.bridge.onFetch = () => (failures-- > 0 ? { ok: false, error: { code: "unavailable", message: "broken off" } } : undefined);
  const [first] = s.bridge.messageWith("M1", "one", [{ name: "a.png", mimeType: "image/png", content: file(2500, PNG) }]);
  assert.deepEqual((await s.take(2)).map((e: any) => e.type), ["message.received", "attachment.received"]);
  assert.equal(s.bridge.fetches.length, 3);
  assert.equal((await s.download(first!)).status, "stored");
  assert.equal(s.bridge.fetches.length, 3, "what is stored is not fetched again");

  failures = 3;
  const [second] = s.bridge.messageWith("M2", "two", [{ name: "b.png", mimeType: "image/png", content: file(2500, PNG) }]);
  const [message, failed] = (await s.events(2)).events;
  assert.deepEqual([message.data.text, failed.type, failed.data.failure, failed.data.file], ["two", "attachment.failed", { reason: "unavailable", retryable: true }, undefined]);
  assert.equal(eventSchemaOf("attachment.failed").validate(failed).ok, true);
  const [a, b] = await Promise.all([s.download(second!), s.download(second!)]);
  assert.deepEqual([a.status, b], ["stored", a]);
  const later = (await s.events(3)).events;
  assert.deepEqual(later.map((e: any) => [e.type, e.data.status ?? null]), [["message.received", null], ["attachment.failed", "failed"], ["attachment.received", "stored"]]);
  assert.notEqual(later[1].id, later[2].id, "news has an id of its own");
  assert.equal(s.files.kept.size, 2);
  await assert.rejects(s.get("0".repeat(32)), code("NOT_FOUND"));

  // A copy that was damaged between the bridge and here is seen, and fetched anew.
  await s.take(3);
  const content = file(2500, PNG);
  const damaged = createHash("sha256").update("M3:0").digest("hex").slice(0, 32);
  writeFileSync(join(s.bridge.files, damaged), Buffer.concat([content.subarray(0, 2499), Buffer.from([content[2499]! ^ 1])]));
  assert.deepEqual(s.bridge.messageWith("M3", "three", [{ name: "c.png", mimeType: "image/png", content }]), [damaged]);
  const whole = (await s.events(2)).events[1];
  assert.deepEqual([whole.type, whole.data.file.digest, s.bridge.fetches.filter((f) => f === damaged).length], ["attachment.received", `sha256:${sha256(content)}`, 2]);
  assert.equal(sha256(s.files.kept.get(whole.data.file.id)!.bytes), sha256(content));
});

test("a bridge or an Apple that is away is no failure of the attachment", async (t) => {
  // Without a second attempt, a single failure would be the end of it.
  const s = await scene(t, { retryMs: [] });
  s.bridge.onFetch = () => (s.bridge.fetches.length === 1 ? { ok: false, error: { code: "not_connected", message: "Apple is away" } } : "vanish");
  const [id] = s.bridge.messageWith("M1", "one", [{ name: "c.png", mimeType: "image/png", content: file(2500, PNG) }]);
  await until("both", () => s.bridge.fetches.length === 2);
  await assert.rejects(s.get(id!), code("imessage.UNAVAILABLE"));
  s.bridge.onFetch = () => undefined;
  await s.bridge.up();
  assert.deepEqual((await s.events(2)).events.map((e: any) => e.type), ["message.received", "attachment.received"]);
});

test("storing goes on where it was after a restart, stores once, and tells once", async (t) => {
  const bridge = await new FakeBridge().up();
  const files = new MemoryFiles();
  const one = await scene(t, { bridge, files, retryMs: [60_000] });
  const content = file(9500, PNG);
  files.onPart = (n) => { if (n === 6) throw new Error("the storage is away"); };
  const [id] = bridge.messageWith("M1", "big", [{ name: "a.png", mimeType: "image/png", content }]);
  await until("the interruption", () => files.parts === 6 && one.h.log.some((l) => /storage_failed/.test(l)));
  assert.equal(files.kept.size, 0);
  await one.h.close();
  files.onPart = () => undefined;
  const two = await scene(t, { bridge, files });
  const { data } = (await two.events(2)).events[1];
  assert.deepEqual([files.parts, files.kept.size, files.begun.size], [10, 1, 1], "only the four that were missing");
  assert.ok(files.kept.get(data.file.id)!.bytes.equals(content));

  // Again a restart, before the application said that it has the event: the same event, and the same file.
  const before = (await two.events(2)).events;
  await two.h.close();
  const three = await scene(t, { bridge, files });
  assert.deepEqual((await three.events(2)).events, before);
  assert.deepEqual([bridge.fetches.length, files.kept.size, (await three.get(id!)).file.id], [2, 1, data.file.id]);
});

test("only takes what the operator allows, and what it says it is", async (t) => {
  const s = await scene(t, { limits: { maxBytes: 5000, types: ["image/*", "application/pdf"] } });
  s.bridge.messageWith("M1", "", [
    { name: "big.png", mimeType: "image/png", content: file(6000, PNG) }, { name: "lies.png", mimeType: "image/png", size: 10, content: file(6000, PNG) },
    { name: "clip.mov", mimeType: "video/quicktime", content: file(100, MOV) }, { name: "tool.png", mimeType: "image/png", content: file(100, "4d5a9000") },
    { name: "really-a-jpeg.png", mimeType: "image/png", content: file(100, JPEG) }, { name: "", content: file(100, PDF) }
  ]);
  const events = (await s.events(7)).events.slice(1);
  const of = (i: number) => events.find((e: any) => e.data.id === [...s.bridge.attachments.keys()][i]).data;
  assert.deepEqual([0, 1, 2, 3].map((i) => of(i).failure), [{ reason: "too_large", retryable: false }, { reason: "too_large", retryable: false }, { reason: "type_not_allowed", retryable: false }, { reason: "type_not_allowed", retryable: false }]);
  assert.deepEqual([of(4).mimeType, of(4).file.contentType], ["image/png", "image/jpeg"], "stored as what it is, reported as what was said");
  assert.deepEqual([of(5).name, of(5).file.contentType], ["attachment", "application/pdf"]);
  assert.equal(s.bridge.fetches.length, 4, "what is too large or not allowed by its own account is not fetched");
  assert.deepEqual(s.bridge.leftFiles(), []);

  const wide = await scene(t);
  wide.bridge.messageWith("M1", "", [{ name: "tool.png", mimeType: "image/png", content: file(100, "4d5a9000") }]);
  assert.equal((await wide.events(2)).events[1].data.file.contentType, "application/octet-stream");
});

test("sends files of the caller, checked, once per key, and says what did not happen", async (t) => {
  const s = await scene(t, { limits: { maxBytes: 5000 } });
  const [png, mov, pdf] = [s.files.add("ada", "photo.png", "image/png", file(2500, PNG)), s.files.add("ada", "clip.mov", "video/quicktime", file(3000, MOV)), s.files.add("ada", "terms.pdf", "application/pdf", file(900, PDF))];
  const sent = await s.send([{ file: png }, { file: mov, name: "holiday.mov" }, { file: pdf }], { text: "with a text" }, "order-1");
  assert.equal(sent.status, "accepted");
  assert.deepEqual(await s.send([{ file: png }, { file: mov, name: "holiday.mov" }, { file: pdf }], { text: "with a text" }, "order-1"), sent);
  assert.equal(s.bridge.sends.length, 1);
  const { text, attachments } = s.bridge.sends[0]!;
  assert.equal(text, "with a text");
  assert.deepEqual(attachments!.map((a) => [a.name, a.mimeType, a.size, `sha256:${a.sha256}`, a.content.equals(s.files.kept.get([png, mov, pdf].find((f) => f.digest === `sha256:${a.sha256}`)!.id)!.bytes)]), [["photo.png", "image/png", 2500, png.digest, true], ["holiday.mov", "video/quicktime", 3000, mov.digest, true], ["terms.pdf", "application/pdf", 900, pdf.digest, true]]);
  await s.send([{ file: png }]);
  assert.equal(s.bridge.sends[1]!.text, "", "an attachment needs no text");
  assert.deepEqual(s.bridge.leftFiles(), []);

  const records = s.h.records().length;
  await assert.rejects(s.send([], {}), code("INVALID_INPUT"));
  await assert.rejects(s.h.call("imessage.messages.send", { account: "support", to: ["+15550100100"] }, { key: "nothing" }), code("INVALID_INPUT"));
  await assert.rejects(s.send([{ file: s.files.add("bob", "his.png", "image/png", file(10, PNG)) }]), code("NOT_FOUND"), "another person's file");
  await assert.rejects(s.send([{ file: { ...png, id: "../../ids_key" } }]), code("NOT_FOUND"));
  await assert.rejects(s.send([{ file: { ...png, digest: `sha256:${"0".repeat(64)}` } }]), code("INVALID_INPUT", "changed"));
  await assert.rejects(s.send([{ file: { ...png, size: 1 } }]), code("INVALID_INPUT", "changed"));
  await assert.rejects(s.send([{ file: png }, { file: s.files.add("ada", "big.png", "image/png", file(5001, PNG)) }]), (e) => code("INVALID_INPUT", "too_large")(e) && (e as Refused).details["attachment"] === 2);
  await assert.rejects(s.send([{ file: s.files.add("ada", "empty.txt", "text/plain", Buffer.alloc(0)) }]), code("INVALID_INPUT", "empty"));
  await assert.rejects(s.send([{ file: s.files.add("ada", "tool.png", "image/png", file(50, "4d5a9000")) }]), code("INVALID_INPUT", "type_mismatch"));
  await assert.rejects(s.h.call("imessage.messages.send", { account: "support", to: ["+15550100100"], attachments: [{ file: png }] }, { key: "p", permissions: ["imessage.read", "imessage.receive"] }), code("FORBIDDEN"));
  assert.equal(s.h.records().length, records, "none of these was begun");
  assert.equal(s.bridge.sends.length, 2);

  s.bridge.onSend = () => ({ ok: false, error: { code: "upload_failed", message: "broken off" } });
  await assert.rejects(s.send([{ file: png }], {}, "retry"), code("imessage.UPLOAD_FAILED"));
  assert.equal(s.h.records().at(-1)!.outcome, "failed");
  s.bridge.onSend = () => ({ ok: true, value: {} });
  assert.equal((await s.send([{ file: png }], {}, "retry")).status, "accepted", "nothing was sent, so the same key may try again");
  s.bridge.onSend = () => "vanish";
  await assert.rejects(s.send([{ file: png }], {}, "gone"), (e) => e instanceof Refused && /may have been sent/.test(e.message));
  assert.equal(s.h.records().at(-1)!.outcome, "unknown", "it had been handed over: whether it went out is not known");
  assert.deepEqual(s.bridge.leftFiles(), []);
});

test("an upload that outlasts the call is reported as not known yet, goes on, and is settled by looking", async (t) => {
  const s = await scene(t);
  const png = s.files.add("ada", "photo.png", "image/png", file(2500, PNG));
  let uploaded = (_: unknown) => {};
  s.bridge.onSend = () => new Promise((r) => (uploaded = () => r({ ok: true, value: {} })));
  await assert.rejects(s.send([{ file: png }], {}, "slow", 1_300), (e) => e instanceof Refused && e.code === "CONFLICT" && e.details["reason"] === "EFFECT_OUTCOME_UNKNOWN");
  assert.equal(s.bridge.leftFiles().length, 1, "the bridge still needs it");
  s.bridge.sending.add(s.h.records().at(-1)!.detail!["message"] as string);
  const status = async () => (await s.h.call("imessage.messages.status", { account: "support", idempotencyKey: "slow" })).status;
  assert.deepEqual([(await s.h.verify()).outcome, await status()], ["unknown", "sending"]);
  s.bridge.sending.clear();
  assert.equal(await status(), "sending", "the provider itself still waits for the answer");
  s.bridge.outcomes.set(s.h.records().at(-1)!.detail!["message"] as string, "accepted");
  uploaded(null);
  await until("the end", () => s.bridge.leftFiles().length === 0);
  assert.deepEqual([(await s.h.verify()).outcome, await status()], ["succeeded", "accepted"]);
  s.bridge.outcomes.clear();
  assert.deepEqual([(await s.h.verify()).outcome, await status()], ["failed", "not_sent"], "the bridge writes a message down before it sends it");
  await assert.rejects(s.send([{ file: png }], {}, "slow"), (e) => e instanceof Refused && e.details["reason"] === "EFFECT_OUTCOME_UNKNOWN", "the key does not send it again");
  assert.equal(s.bridge.sends.length, 1);
});

test("an account's attachments are that account's, and that tenant's", async (t) => {
  const [a, b, c] = [await new FakeBridge().up(), await new FakeBridge("mailto:b@example.test").up(), await new FakeBridge("mailto:c@example.test").up()];
  const files = new MemoryFiles();
  const h = await host({ sales: { socket: a.socket, tenant: "acme" }, legal: { socket: b.socket, tenant: "acme" }, other: { socket: c.socket, tenant: "globex" } }, { storage: files });
  t.after(async () => { await h.close(); await Promise.all([a, b, c].map((x) => x.leave())); });
  await until("the bridges", async () => (await h.call("imessage.accounts.list", {}, { tenant: "acme" })).items[0].handle);
  const [id] = a.messageWith("M1", "", [{ name: "a.png", mimeType: "image/png", content: file(100, PNG) }]);
  const page = await until("it", async () => { const p = await h.call("imessage.events.read", {}, { tenant: "acme" }); return p.events.length === 2 && p; });
  assert.deepEqual([page.events[1].tenant, files.kept.get(page.events[1].data.file.id)!.tenant], ["acme", "acme"]);
  const get = (account: string, tenant?: string) => h.call("imessage.attachments.get", { account, id }, tenant ? { tenant } : {});
  assert.equal((await get("sales", "acme")).status, "stored");
  for (const [account, tenant] of [["legal", "acme"], ["sales", "globex"], ["sales", undefined]] as const) await assert.rejects(get(account, tenant), code("NOT_FOUND"), `${account} ${tenant}`);
  await assert.rejects(h.call("imessage.attachments.download", { account: "sales", id }, { tenant: "globex" }), code("NOT_FOUND"));
  await assert.rejects(h.call("imessage.attachments.get", { account: "sales", id }, { tenant: "acme", permissions: ["imessage.read", "imessage.send"] }), code("FORBIDDEN"));
  const theirs = files.add("ada", "x.png", "image/png", file(10, PNG), "globex");
  await assert.rejects(h.call("imessage.messages.send", { account: "sales", to: ["+15550100100"], attachments: [{ file: theirs }] }, { tenant: "acme", key: "x" }), code("NOT_FOUND"), "another tenant's file");
});

test("what a file is, and what a name is", () => {
  const says = (type: string | null, hex: string) => { const r = recognise(type, Buffer.from(hex.padEnd(32, "0"), "hex")); return [r.type, r.contradicts]; };
  assert.deepEqual(says("image/png; x=1", PNG), ["image/png", false]);
  assert.deepEqual(says("image/heic", "00000024667479706865696300000000"), ["image/heic", false]);
  assert.deepEqual(says("video/mp4", "00000020667479706d70343200000000"), ["video/mp4", false]);
  assert.deepEqual(says("audio/x-m4a", "00000020667479704d34412000000000"), ["audio/x-m4a", false]);
  assert.deepEqual(says("image/png", JPEG), ["image/jpeg", true]);
  assert.deepEqual(says(null, PDF), ["application/pdf", false]);
  assert.deepEqual(says(null, "00"), ["application/octet-stream", false]);
  assert.deepEqual(says("application/x-unheard-of", "00"), ["application/x-unheard-of", false], "what is not known is taken at its word");
  assert.deepEqual(["a.txt", "../../a.txt", "C:\\x\\a.txt", "..", "", "/", "in\u202Evoice\n.txt", "é".repeat(300)].map(safeName), ["a.txt", "a.txt", "a.txt", "attachment", "attachment", "attachment", "invoice.txt", "é".repeat(200)]);
});

test("a reply takes files as any message does, and does not go out as one if what runs the account is replaced meanwhile", async (t) => {
  const s = await scene(t);
  const sent = s.files.add("ada", "chart.png", "image/png", file(500, PNG));
  const reply = (key: string, more: object = {}) => s.h.call("imessage.messages.reply", { account: "support", conversation: "tel:+15550100100", message: "M0", attachments: [{ file: sent }], ...more }, { key });
  assert.equal((await reply("a")).status, "accepted");
  assert.deepEqual(s.bridge.sends.map((m) => [m.replyTo, m.text, m.attachments!.map((a) => a.name)]), [["M0", "", ["chart.png"]]]);
  await assert.rejects(reply("b", { attachments: undefined }), code("INVALID_INPUT"));
  const read = s.files.read.bind(s.files);
  s.files.read = async (...of) => {
    // Between the question whether it can be done and the doing.
    await s.bridge.down();
    s.bridge.acts = undefined;
    await s.bridge.up();
    await until("the other", async () => (await s.h.call("imessage.accounts.list", {})).items[0].interactions.reply === "unavailable");
    return read(...of);
  };
  await assert.rejects(reply("c"), code("imessage.NOT_OFFERED"));
  assert.equal(s.bridge.sends.length, 1);
});

test("an attachment that its sender takes back is not handed over any more, whether it is here, on its way or neither", async (t) => {
  const s = await scene(t);
  const picture = (guid: string) => s.bridge.messageWith(guid, "", [{ name: "p.png", mimeType: "image/png", content: file(2000, PNG) }])[0]!;
  const [taken, kept] = [picture("M1"), picture("M2")];
  await s.events(4);
  let arrive!: () => void;
  const gate = new Promise<void>((r) => (arrive = r));
  s.bridge.onFetch = async () => { await gate; return { ok: false, error: { code: "unknown_attachment", message: "taken back meanwhile" } }; };
  const moving = picture("M3");
  await until("it to be on its way", () => s.bridge.fetches.includes(moving));
  for (const [guid, id] of [["M1", taken], ["M3", moving]] as const) {
    s.bridge.attachments.delete(id);
    s.bridge.arrives({ kind: "unsend", guid: `U${guid}`, whole: true, part: null, sender: "tel:+15550100", message: guid, conversation: null });
  }
  arrive();
  const seen = async () => (await s.h.call("imessage.events.read")).events as ImessageEvent[];
  await until("both", async () => (await seen()).filter((e) => e.type === "message.unsent").length === 2);
  await until("the transfer to end", () => s.h.log.some((l) => /unknown_attachment/.test(l)));
  assert.deepEqual((await seen()).filter((e) => e.type.startsWith("attachment.")).map((e) => e.data["id"]), [kept]);
  await assert.rejects(s.get(moving), /NOT_FOUND/);
  assert.equal(s.files.kept.size, 2, "what the application's storage has already is the application's to delete");
});
