/** The provider against a stand-in for the bridge. Nothing here is evidence about iMessage itself. */
import { test, type TestContext } from "node:test";
import assert from "node:assert/strict";
import { getIntegration, lintIntegration } from "@appport/protocol";
import { providerConformance } from "@appport/testing/providers";
import { eventSchemaOf, imessage, messageId, publishImessageEvents, toHandle, type ImessageEvent, type PublishedEvent } from "../src/index.js";
import { FakeBridge } from "./support/bridge.js";
import { ALL, host, Refused, until } from "./support/host.js";

const code = (expected: string) => (e: unknown) => e instanceof Refused && e.code === expected;
async function scene(t: TestContext, more: { tenant?: string } = {}) {
  const bridge = await new FakeBridge().up();
  const h = await host({ support: { socket: bridge.socket, ...more } });
  t.after(async () => { await h.close(); await bridge.leave(); });
  await until("the bridge", async () => (await h.call("imessage.accounts.list", {}, more.tenant ? { tenant: more.tenant } : {})).items[0].handle);
  return { bridge, h, send: (key: string, o: object = {}) => h.call("imessage.messages.send", { account: "support", to: ["+1 (555) 010-0100"], text: "a private text" }, { key, ...o }) };
}

test("providerConformance, and a manifest that says what an application needs and nothing of how it is done", async () => {
  const report = await providerConformance(imessage, { config: { accounts: {} } });
  assert.deepEqual(report.failures, []);
  const h = await host({});
  const manifest = h.application.manifest() as any;
  assert.ok(getIntegration(manifest));
  assert.deepEqual(lintIntegration(manifest).filter((l: any) => !/declares no state verification/.test(l.message)), []);
  assert.deepEqual(manifest.capabilities.filter((c: any) => c.name.startsWith("imessage.")).map((c: any) => [c.name, c.effect, c.authorization]).sort(), [
    ["imessage.accounts.list", "observation", ["imessage.read"]],
    ["imessage.conversations.get", "observation", ["imessage.conversations.read"]], ["imessage.conversations.list", "observation", ["imessage.conversations.read"]],
    ["imessage.conversations.participants", "observation", ["imessage.participants.read"]], ["imessage.events.read", "observation", ["imessage.consume"]],
    ["imessage.groups.create", "consequential", ["imessage.groups.create", "imessage.send"]],
    ["imessage.groups.participants.add", "consequential", ["imessage.groups.modify"]], ["imessage.groups.participants.remove", "consequential", ["imessage.groups.modify"]],
    ["imessage.messages.delivery", "observation", ["imessage.messages.delivery"]], ["imessage.messages.edit", "consequential", ["imessage.messages.edit"]], ["imessage.messages.react", "consequential", ["imessage.messages.react"]], ["imessage.messages.read.mark", "consequential", ["imessage.messages.read.mark"]], ["imessage.messages.read.receipts", "observation", ["imessage.messages.read.receipts"]], ["imessage.messages.reply", "consequential", ["imessage.messages.reply"]],
    ["imessage.messages.send", "consequential", ["imessage.send"]], ["imessage.messages.status", "observation", ["imessage.send"]], ["imessage.messages.unsend", "consequential", ["imessage.messages.unsend"]],
    ["imessage.participants.get", "observation", ["imessage.conversations.read", "imessage.participants.read"]],
    ["imessage.presence.typing", "observation", ["imessage.presence.typing"]], ["imessage.presence.typing.start", "consequential", ["imessage.presence.typing.send"]], ["imessage.presence.typing.stop", "consequential", ["imessage.presence.typing.send"]], ["imessage.recipients.resolve", "observation", ["imessage.recipients.resolve"]]
  ]);
  assert.deepEqual(manifest.events.map((e: any) => e.name).sort(), ["imessage.conversation.discovered", "imessage.conversation.members.changed", "imessage.conversation.updated", "imessage.message.delivered", "imessage.message.edited", "imessage.message.reaction", "imessage.message.read", "imessage.message.received", "imessage.message.sent", "imessage.message.unreadable", "imessage.message.unsent", "imessage.message.unsupported", "imessage.participant.discovered", "imessage.presence.typing.started", "imessage.presence.typing.stopped"]);
  assert.doesNotMatch(JSON.stringify(manifest), /imsg|rust|socket|apns|courier|madrid|bridge/i);
  await h.close();
});

test("sends once per key, with an id the caller can work out beforehand", async (t) => {
  const { bridge, h, send } = await scene(t);
  const sent = await send("order-1");
  const id = messageId({ principalId: "ada", idempotencyKey: "order-1", account: "support" });
  assert.deepEqual(sent, { id, account: "support", conversation: { id: "tel:+15550100100", kind: "direct", participants: ["tel:+15550100100"] }, at: "2025-10-09T08:53:20.000Z", status: "accepted" });
  assert.match(id, /^[0-9A-F]{8}-[0-9A-F]{4}-4[0-9A-F]{3}-8[0-9A-F]{3}-[0-9A-F]{12}$/);
  assert.deepEqual(await send("order-1"), sent);
  assert.deepEqual(bridge.sends.map((s) => [s.guid, s.to, s.text]), [[id, ["tel:+15550100100"], "a private text"]]);
  assert.notEqual(messageId({ principalId: "bob", idempotencyKey: "order-1", account: "support" }), id, "another caller's key is another message");
  const group = await h.call("imessage.messages.send", { account: "support", to: ["b@example.test", "A@Example.test", "a@example.test"], text: "hi" }, { key: "g" });
  assert.deepEqual(group.conversation, { id: "group:GROUP-1", kind: "group", participants: ["mailto:a@example.test", "mailto:b@example.test"] });
  assert.doesNotMatch(h.log.join("\n"), /private text|555|example\.test/, "who and what stays out of the log");
});

test("tells what did not happen from what may have, and looks it up without sending", async (t) => {
  const { bridge, h, send } = await scene(t);
  const refuse = (c: string, more: object = {}) => () => ({ ok: false as const, error: { code: c, message: "no", ...more } });
  for (const [said, expected, more] of [["not_reachable", "imessage.NOT_REACHABLE", { handles: ["tel:+15550100100"] }], ["rejected", "imessage.REJECTED", { status: 5000 }], ["not_connected", "imessage.UNAVAILABLE", {}], ["lookup_failed", "imessage.UNAVAILABLE", {}], ["not_sent", "imessage.NOT_SENT", {}]] as const) {
    bridge.onSend = refuse(said, more);
    await assert.rejects(send(said), (e) => code(expected)(e) && (said !== "not_reachable" || String((e as Refused).details["recipients"]) === "tel:+15550100100"), said);
    assert.equal(h.records().at(-1)!.outcome, "failed", said);
  }
  assert.equal(bridge.sends.length, 0);
  assert.doesNotMatch(JSON.stringify(h.records()) + h.log.join(), /5550100|private text/, "nor is it in a record to whom");

  bridge.onSend = refuse("unconfirmed");
  await assert.rejects(send("u"), (e) => e instanceof Refused && /may have been sent/.test(e.message));
  assert.equal(h.records().at(-1)!.outcome, "unknown");
  const id = messageId({ principalId: "ada", idempotencyKey: "u", account: "support" });
  assert.equal((await h.verify()).outcome, "failed", "the bridge writes a message down before it sends it, and has no such message");
  bridge.outcomes.set(id, "unconfirmed");
  assert.equal((await h.verify()).outcome, "unknown");
  bridge.outcomes.set(id, "accepted");
  assert.deepEqual(await h.verify(), { outcome: "succeeded", evidence: { account: "support", message: id, status: "accepted" } });
  const status = (o: object = {}) => h.call("imessage.messages.status", { account: "support", idempotencyKey: "u" }, o);
  assert.deepEqual(await status(), { id, status: "accepted" });
  assert.equal((await status({ id: "bob" })).status, "not_sent", "each knows of their own");
  bridge.outcomes.set(id, "rejected");
  assert.equal((await h.verify()).outcome, "failed");

  bridge.onSend = () => "vanish";
  await assert.rejects(send("v"));
  assert.equal(h.records().at(-1)!.outcome, "unknown", "the bridge went away with it");
  await assert.rejects(send("w"), code("imessage.UNAVAILABLE"));
  assert.equal(h.records().length, 7, "without a bridge nothing was begun");
  assert.equal((await h.verify()).outcome, "unknown");
});

test("nothing is sent, read or looked up without its own permission", async (t) => {
  const { bridge, h, send } = await scene(t);
  const calls: Record<string, () => Promise<unknown>> = {
    "imessage.send": () => send("p", { permissions: ALL.filter((p) => p !== "imessage.send") }),
    "imessage.read": () => h.call("imessage.accounts.list", {}, { permissions: ALL.filter((p) => p !== "imessage.read") }),
    "imessage.recipients.resolve": () => h.call("imessage.recipients.resolve", { account: "support", recipients: ["a@example.test"] }, { permissions: ALL.filter((p) => p !== "imessage.recipients.resolve") }),
    "imessage.consume": () => h.call("imessage.events.read", {}, { permissions: ALL.filter((p) => p !== "imessage.consume") })
  };
  for (const [permission, call] of Object.entries(calls)) await assert.rejects(call(), code("FORBIDDEN"), permission);
  await assert.rejects(h.call("imessage.messages.send", { account: "support", to: ["a@example.test"], text: "x" }), "without an idempotency key");
  for (const bad of [{ to: [] }, { to: ["5550100"] }, { to: ["someone"] }, { text: "" }, { account: "other" }, { extra: 1 }]) await assert.rejects(h.call("imessage.messages.send", { account: "support", to: ["a@example.test"], text: "x", ...bad }, { key: "k" }), JSON.stringify(bad));
  assert.deepEqual([bridge.sends.length, h.records().length], [0, 0]);
});

test("an account of one tenant does not exist for another, nor do its messages", async (t) => {
  const { bridge, h } = await scene(t, { tenant: "acme" });
  bridge.message("M1", "for acme");
  assert.deepEqual((await h.call("imessage.events.read", { waitMs: 2000 }, { tenant: "acme" })).events.map((e: ImessageEvent) => [e.tenant, e.data["text"]]), [["acme", "for acme"]]);
  for (const who of [{ tenant: "globex" }, {}]) {
    assert.deepEqual((await h.call("imessage.accounts.list", {}, who)).items, []);
    await assert.rejects(h.call("imessage.messages.send", { account: "support", to: ["a@example.test"], text: "x" }, { key: "k", ...who }), code("NOT_FOUND"));
    await assert.rejects(h.call("imessage.recipients.resolve", { account: "support", recipients: ["a@example.test"] }, who), code("NOT_FOUND"));
  }
  assert.deepEqual((await h.call("imessage.events.read", {}, { tenant: "globex" })).events, []);
  const cursor = (await h.call("imessage.events.read", {}, { tenant: "globex" })).cursor;
  await h.call("imessage.events.read", { cursor }, { tenant: "globex" });
  // Neither does the consumer of the accounts of no tenant, nor publishing it to everyone.
  const errors: string[] = [];
  const stop = new AbortController();
  const publish = (tenant?: string) => publishImessageEvents({ read: (input) => h.call("imessage.events.read", { ...input, waitMs: 50 }, tenant ? { tenant } : {}), emit: async () => assert.fail("published"), signal: stop.signal, retryMs: 10, onError: (e) => errors.push(String(e)) });
  const both = [publish(), publish("acme")];
  await until("the complaint", () => errors.length > 1);
  stop.abort();
  await Promise.all(both);
  assert.match(errors[0]!, /belongs to another tenant/);
  assert.equal(bridge.inbox.size, 1, "another's reading releases nothing");
});

test("an event is released only when its reader has stored it, and keeps its id through every repeat", async (t) => {
  const { bridge, h } = await scene(t);
  bridge.message("M1", "one");
  const first = await h.call("imessage.events.read", { waitMs: 2000 });
  assert.deepEqual([first.events.length, bridge.acknowledged], [1, []]);
  assert.deepEqual((await h.call("imessage.events.read")).events, first.events, "not confirmed: the same again");

  // The bridge restarts and brings it again, once.
  await bridge.down();
  await until("the loss", async () => (await h.call("imessage.accounts.list")).items[0].state === "disconnected");
  await bridge.up();
  await until("the bridge", async () => (await h.call("imessage.accounts.list")).items[0].state === "connected");
  bridge.message("M2", "two");
  const both = await until("both", async () => { const p = await h.call("imessage.events.read"); return p.events.length === 2 && p; });
  assert.deepEqual(both.events[0], first.events[0]);

  // Stored while the bridge is away: it hears of it when it is back, and the application not again.
  await bridge.down();
  await until("the loss", async () => (await h.call("imessage.accounts.list")).items[0].state === "disconnected");
  assert.deepEqual((await h.call("imessage.events.read", { cursor: both.cursor })).events, []);
  await bridge.up();
  await until("the bridge to forget them", () => bridge.inbox.size === 0);
  assert.deepEqual((await h.call("imessage.events.read")).events, []);

  // Another process of the application: what was not confirmed comes with the same id, and an old cursor releases nothing.
  bridge.message("M3", "three");
  const third = await until("the third", async () => (await h.call("imessage.events.read")).events[0]);
  await h.close();
  const again = await host({ support: { socket: bridge.socket } });
  t.after(() => again.close());
  const repeated = await until("it again", async () => (await again.call("imessage.events.read", { cursor: both.cursor })).events[0]);
  assert.deepEqual(repeated, third);
  assert.equal(bridge.inbox.size, 1);
});

test("every kind of event in the provider's own terms, as its schema says", async (t) => {
  const { bridge, h } = await scene(t);
  bridge.message("M1", "see this", { participants: ["mailto:me@example.test", "tel:+15550100", "mailto:c@example.test"], group: "G1", groupName: "Trip", subject: "Re", replyTo: "M0", link: { url: "https://example.com/", title: "Example" }, attachments: [{ name: "a.png", mimeType: "image/png", size: 12 }, { name: "b", mimeType: null, size: null }] });
  bridge.message("M2", "from my phone", { sender: "mailto:me@example.test" });
  bridge.arrives({ kind: "delivered", guid: "M9", by: "tel:+15550100", key: "101:M9:aa" });
  bridge.arrives({ kind: "read", guid: "M9", by: "tel:+15550100", key: "102:M9:aa" });
  bridge.arrives({ kind: "other", guid: "M3", what: "reaction" });
  bridge.arrives({ kind: "unreadable", guid: "M4" });
  const { events } = await until("all", async () => { const p = await h.call("imessage.events.read"); return p.events.length === 6 && p; });
  for (const event of events as ImessageEvent[]) assert.deepEqual(eventSchemaOf(event.type).validate(event), { ok: true, value: event });
  const { id, ...message } = events[0];
  assert.match(id, /^[0-9a-f]{32}$/);
  assert.deepEqual(message, {
    provider: "imessage", account: "support", at: "2025-10-09T08:53:20.000Z", type: "message.received",
    data: {
      id: "M1", conversation: { id: "group:G1", kind: "group", participants: ["mailto:c@example.test", "tel:+15550100"], name: "Trip" }, sender: "tel:+15550100", recipients: ["mailto:me@example.test", "mailto:c@example.test"],
      at: "2025-10-09T08:53:20.000Z", text: "see this", subject: "Re", replyTo: "M0", link: { url: "https://example.com/", title: "Example" }, attachments: [{ name: "a.png", mimeType: "image/png", size: 12 }, { name: "b" }]
    }
  });
  assert.deepEqual([events[2].data, events[3].data], [{ message: "M9", by: "tel:+15550100" }, { message: "M9", by: "tel:+15550100", own: false }], "an earlier bridge does not say in which conversation");
  assert.deepEqual(events.slice(1).map((e: ImessageEvent) => [e.type, e.data["message"] ?? e.data["id"]]), [["message.sent", "M2"], ["message.delivered", "M9"], ["message.read", "M9"], ["message.unsupported", "M3"], ["message.unreadable", "M4"]]);
  assert.equal(new Set(events.map((e: ImessageEvent) => e.id)).size, 6);
});

test("publishes to the application's own events, and releases one only when it was kept", async (t) => {
  const { bridge, h } = await scene(t);
  const kept: PublishedEvent[] = [];
  const stop = new AbortController();
  let failures = 2;
  const errors: unknown[] = [];
  const running = publishImessageEvents({
    read: (input) => h.call("imessage.events.read", input), signal: stop.signal, retryMs: 10, onError: (e) => errors.push(e),
    emit: async (event) => { if (failures-- > 0) throw new Error("disk full"); kept.push(event); await h.application.emit(event as never); }
  });
  bridge.message("M1", "one");
  await until("it to be released", () => bridge.inbox.size === 0);
  assert.deepEqual([errors.length, kept.map((e) => [e.name, e.payload.data["text"], e.eventId === e.payload.id])], [2, [["imessage.message.received", "one", true]]]);
  stop.abort();
  await running;
});

test("says so when Apple wants the device registered again, or the bridge is another version", async (t) => {
  const { bridge, h } = await scene(t);
  assert.deepEqual(h.instance.health!(), { state: "ready" });
  bridge.registrationNeeded = true;
  bridge.say();
  await until("the state", async () => (await h.call("imessage.accounts.list")).items[0].state === "registration_needed");
  assert.deepEqual(h.instance.health!(), { state: "degraded", detail: "support: registration needed" });
  const old = new FakeBridge();
  old.protocol = "appport.imessage-bridge/2";
  await old.up();
  old.message("M1", "unknown language");
  const other = await host({ x: { socket: old.socket } });
  t.after(async () => { await other.close(); await old.leave(); });
  await until("the complaint", () => other.log.some((l) => /speaks appport.imessage-bridge\/2/.test(l)));
  assert.equal((await other.call("imessage.accounts.list")).items[0].state, "disconnected");
  assert.deepEqual((await other.call("imessage.events.read")).events, []);
});

test("handles", () => {
  assert.deepEqual(["+1 (555) 010-0100", "tel:+15550100100", "Ann@Example.com", "mailto:ann@example.com"].map(toHandle), ["tel:+15550100100", "tel:+15550100100", "mailto:ann@example.com", "mailto:ann@example.com"]);
  for (const bad of ["", "5550100", "ann", "a@b", "a@b.c,d@e.f", "+0123456789", "tel:ann@", "+1555010010x"]) assert.throws(() => toHandle(bad), bad);
});
