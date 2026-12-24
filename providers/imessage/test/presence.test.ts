/** Delivery, read receipts and typing, against a stand-in for the bridge. Nothing here is evidence about iMessage itself. */
import { test, type TestContext } from "node:test";
import assert from "node:assert/strict";
import { MemoryEventLog } from "@appport/core";
import { eventSchemaOf, publishImessagePresence, withoutPresence, type ImessageEvent } from "../src/index.js";
import { FakeBridge } from "./support/bridge.js";
import { ALL, host, Refused, until } from "./support/host.js";

const [ME, ANN, BEN, CAT] = ["mailto:me@example.test", "mailto:ann@example.test", "tel:+15550100001", "mailto:cat@example.test"];
const G = "group:G1";
const M = "11111111-1111-4111-8111-111111111111";
const AT = 1_760_000_000_000;
const ISO = "2025-10-09T08:53:20.000Z";
const later = (s: number) => new Date(AT + s * 1000).toISOString();
const code = (expected: string) => (e: unknown) => e instanceof Refused && e.code === expected;
/** The answer of AppPort itself for an act of which nobody knows whether it was done. */
const unknown = (e: unknown) => e instanceof Refused && e.details["reason"] === "EFFECT_OUTCOME_UNKNOWN";
const NEW = ["delivery", "read.receipts", "read.mark", "typing", "typing.send"];

async function scene(t: TestContext, options: Parameters<typeof host>[1] & { tenant?: string; prepare?: (bridge: FakeBridge) => void } = {}) {
  const bridge = new FakeBridge(ME);
  options.prepare?.(bridge);
  await bridge.up();
  bridge.knows(ANN, [ANN]);
  bridge.knows(G, [ANN, BEN], { name: "Trip" });
  const h = await host({ support: { socket: bridge.socket, ...(options.tenant ? { tenant: options.tenant } : {}) } }, options);
  t.after(async () => { await h.close(); await bridge.leave(); });
  const who = options.tenant ? { tenant: options.tenant } : {};
  let n = 0;
  const call = (name: string, input: object = {}, o: object = {}) => h.call(name, { account: "support", ...input }, { ...who, ...(/\.(mark|start|stop|send|react)$/.test(name) ? { key: `k${(n += 1)}` } : {}), ...o });
  const account = async () => (await h.call("imessage.accounts.list", {}, who)).items[0];
  await until("the bridge", async () => (await account()).handle);
  /** What a consumer hears that keeps asking. */
  const heard: ImessageEvent[] = [];
  let cursor: string | undefined;
  const listen = async (waitMs = 0) => {
    const page = await call("imessage.presence.typing", { ...(cursor ? { cursor } : {}), waitMs });
    cursor = page.cursor;
    heard.push(...page.events);
    return page;
  };
  await listen();
  const events = () => heard.map((e) => [e.type.split(".").at(-1), e.data["participant"], ...(e.data["reason"] ? [e.data["reason"]] : [])]);
  return { bridge, h, call, account, listen, heard, events };
}
const sent = (more: object = {}) => ({ sent: { guid: M, to: [ANN, BEN], group: "G1", name: "Trip", direct: false, state: "accepted", status: 0, at: AT, ...more }, sender: ME, conversation: { id: G, direct: false, group: "G1", participants: [ANN, BEN], name: "Trip" }, by: {} as Record<string, unknown> });

test("says of each person only what their own devices said, and has no word for all of them", async (t) => {
  const { bridge, call } = await scene(t);
  bridge.receipts.set(M, { ...sent(), by: { [ANN]: { delivered: { at: AT + 1000, heard: AT + 2000 }, read: { at: AT + 5000, heard: AT + 6000 } }, [CAT]: { delivered: { at: null, heard: AT + 3000 } }, [ME]: { read: { at: null, heard: AT, here: false } } } });
  const { observedAt, ...delivery } = await call("imessage.messages.delivery", { message: M });
  assert.ok(Math.abs(Date.parse(observedAt) - Date.now()) < 5000);
  const conversation = { id: G, kind: "group", participants: [ANN, BEN].sort(), name: "Trip" };
  assert.deepEqual(delivery, {
    account: "support", message: M, conversation, sending: { status: "accepted", at: ISO, source: "apple" },
    participants: [{ participant: ANN, addressed: true, state: "delivered", at: later(1), observedAt: later(2) }, { participant: BEN, addressed: true, state: "unknown" }, { participant: CAT, addressed: false, state: "delivered", observedAt: later(3) }]
  }, "Cat's address is nobody's that it was sent to, and no time is made up for it");
  const { observedAt: _, ...reading } = await call("imessage.messages.read.receipts", { message: M });
  assert.deepEqual(reading, { account: "support", message: M, conversation, participants: [{ participant: ANN, addressed: true, state: "read", at: later(5), observedAt: later(6) }, { participant: BEN, addressed: true, state: "unknown" }] });
});

test("tells apart what was handed over, what Apple took, what arrived and what nobody said", async (t) => {
  const { bridge, call } = await scene(t);
  const delivery = async (known: object) => {
    bridge.receipts.set(M, known as never);
    const { sending, participants } = await call("imessage.messages.delivery", { message: M });
    return [sending.status, sending.source, participants.map((p: any) => p.state).join()];
  };
  const one = (more: object, by: object = {}) => ({ ...sent({ to: [ANN], direct: true, ...more }), by });
  const said = { at: AT, heard: AT };
  assert.deepEqual(await delivery({ ...one({ state: "sending", status: undefined, at: undefined }) }), ["sending", undefined, "unknown"]);
  assert.deepEqual(await delivery(one({ state: "unconfirmed", status: null })), ["unconfirmed", undefined, "unknown"]);
  assert.deepEqual(await delivery(one({ state: "accepted" })), ["accepted", "apple", "unknown"], "that Apple took it is not that it arrived");
  assert.deepEqual(await delivery(one({ state: "accepted", status: null }, { [ANN]: { delivered: said } })), ["accepted", "device", "delivered"]);
  assert.deepEqual(await delivery(one({ state: "rejected", status: 5032 })), ["rejected", "apple", "unknown"]);
  assert.deepEqual(await delivery(one({}, { [ANN]: { read: said } })), ["accepted", "apple", "unknown"], "who may see only this is not told that it was read");
  assert.deepEqual(await delivery(one({}, { [ANN]: { failed: { ...said, status: 7 } } })), ["accepted", "apple", "failed"]);
  assert.equal((await call("imessage.messages.delivery", { message: M })).participants[0].code, 7);
  assert.deepEqual(await delivery(one({}, { [ANN]: { failed: { ...said, status: 7 }, delivered: said } })), ["accepted", "apple", "delivered"], "one device could not, another has it");
  // However it is asked and whatever is missing, nothing goes out.
  assert.deepEqual([bridge.sends, bridge.requests, bridge.hints], [[], [], []]);
});

test("of a message from someone else, whether the account read it; of one that is not known, that", async (t) => {
  const { bridge, call } = await scene(t);
  const theirs = { sent: null, sender: ANN, conversation: { id: ANN, direct: true, group: null, participants: [ANN], name: null }, by: {} as object };
  bridge.receipts.set(M, theirs);
  const read = async () => { const { own, participants } = await call("imessage.messages.read.receipts", { message: M }); return [own, participants]; };
  assert.deepEqual(await read(), [{ state: "unknown" }, []]);
  bridge.receipts.set(M, { ...theirs, by: { [ME]: { read: { at: AT, heard: AT } } } });
  assert.deepEqual(await read(), [{ state: "read", at: ISO, observedAt: ISO, here: false }, []]);
  bridge.receipts.set(M, { ...theirs, by: { [ME]: { read: { at: null, heard: AT, here: true } } } });
  assert.deepEqual(await read(), [{ state: "read", observedAt: ISO, here: true }, []]);
  // The owner's own, from another device: to whom it went is not known here.
  bridge.receipts.set(M, { ...theirs, sender: ME, by: { [ANN]: { read: { at: AT, heard: AT } } } });
  assert.deepEqual(await read(), [undefined, [{ participant: ANN, state: "read", at: ISO, observedAt: ISO }]]);
  await assert.rejects(call("imessage.messages.delivery", { message: M }), code("imessage.NOT_OWN_MESSAGE"));
  for (const what of ["delivery", "read.receipts"]) await assert.rejects(call(`imessage.messages.${what}`, { message: "nobody's" }), code("imessage.UNKNOWN_MESSAGE"));
  assert.deepEqual(bridge.hints, []);
});

test("the events name the one person and the conversation, and tell the owner's reading from a recipient's", async (t) => {
  const { bridge, h } = await scene(t);
  const conversation = { id: G, direct: false, group: "G1", participants: [ANN, BEN], name: "Trip" };
  bridge.arrives({ kind: "read", guid: "M1", by: BEN, conversation });
  bridge.arrives({ kind: "read", guid: "M2", by: ME, conversation });
  bridge.arrives({ kind: "delivered", guid: "M1", by: ANN, conversation, key: "101:M1" });
  const { events } = await until("three", async () => { const p = await h.call("imessage.events.read"); return p.events.length === 3 && p; });
  assert.deepEqual(events.map((e: ImessageEvent) => [e.type, e.data["message"], e.data["by"], e.data["own"], (e.data["conversation"] as { id: string }).id]), [["message.read", "M1", BEN, false, G], ["message.read", "M2", ME, true, G], ["message.delivered", "M1", ANN, undefined, G]]);
  for (const event of events) assert.deepEqual(eventSchemaOf(event.type).validate(event), { ok: true, value: event });
  assert.deepEqual(bridge.hints, [], "that it was read here is said to nobody");
});

test("says that the account read or types only when it is asked to, and no more than it knows of that", async (t) => {
  const { bridge, h, call } = await scene(t);
  assert.deepEqual(await call("imessage.messages.read.mark", { conversation: "Ann@example.test", message: M }), { account: "support", conversation: ANN, message: M, at: ISO, status: "dispatched" });
  assert.deepEqual(await call("imessage.presence.typing.start", { conversation: G }), { account: "support", conversation: G, typing: true, at: ISO, status: "accepted" });
  bridge.onHint = () => ({ ok: true, value: { state: "dispatched", at: AT } });
  assert.equal((await call("imessage.presence.typing.stop", { conversation: G })).status, "dispatched");
  assert.deepEqual(bridge.hints.map(({ type, conversation, message, typing }) => [type, conversation, message ?? typing]), [["read", ANN, M], ["typing", G, true], ["typing", G, false]]);
  const refusals = [["own_message", "OWN_MESSAGE"], ["superseded", "SUPERSEDED"], ["not_reachable", "NOT_REACHABLE"], ["unknown_message", "UNKNOWN_MESSAGE"], ["message_unsent", "MESSAGE_UNSENT"], ["unknown_conversation", "UNKNOWN_CONVERSATION"], ["not_a_member", "NOT_A_MEMBER"], ["not_connected", "UNAVAILABLE"], ["rejected", "REJECTED"]] as const;
  for (const [said, expected] of refusals) {
    bridge.onHint = () => ({ ok: false, error: { code: said, message: "no" } });
    await assert.rejects(call("imessage.messages.read.mark", { conversation: ANN, message: M }), code(`imessage.${expected}`), said);
  }
  await assert.rejects(call("imessage.presence.typing.start", { conversation: ANN }, { key: undefined }), "without a key");
  const before = bridge.hints.length;
  bridge.onHint = () => ({ ok: false, error: { code: "unconfirmed", message: "it broke" } });
  await assert.rejects(call("imessage.messages.read.mark", { conversation: ANN, message: M }), unknown);
  await assert.rejects(call("imessage.presence.typing.start", { conversation: ANN }, { key: "t" }), unknown);
  await assert.rejects(call("imessage.presence.typing.start", { conversation: ANN }, { key: "t" }), unknown);
  assert.equal(bridge.hints.length, before + 2, "nothing that may have gone out goes out again");
  assert.doesNotMatch(h.log.join("\n"), /ann@/);
});

test("each has a permission of its own, and none comes with another", async (t) => {
  const { bridge, call } = await scene(t);
  bridge.receipts.set(M, sent());
  const calls: Array<[string, string, object]> = [
    ["imessage.messages.delivery", "imessage.messages.delivery", { message: M }], ["imessage.messages.read.receipts", "imessage.messages.read.receipts", { message: M }],
    ["imessage.messages.read.mark", "imessage.messages.read.mark", { conversation: ANN, message: M }], ["imessage.presence.typing", "imessage.presence.typing", {}],
    ["imessage.presence.typing.start", "imessage.presence.typing.send", { conversation: ANN }], ["imessage.presence.typing.stop", "imessage.presence.typing.send", { conversation: ANN }]
  ];
  for (const [name, permission, input] of calls) {
    await assert.rejects(call(name, input, { permissions: ALL.filter((p) => p !== permission) }), code("FORBIDDEN"), name);
    await call(name, input, { permissions: [permission] });
  }
  assert.equal(bridge.hints.length, 3);
});

test("someone types, once for each time they start, until they stop", async (t) => {
  const { bridge, call, listen, heard, events } = await scene(t);
  const group = { conversation: { id: G, direct: false, group: "G1", participants: [ANN, BEN], name: "Trip" } };
  const now = Date.now();
  bridge.types(ANN, true, { at: now - 300 });
  bridge.types(ANN, true, { at: now - 200 });
  bridge.types(BEN, true, { ...group, at: now - 200 });
  await until("both", async () => (await listen()).typing.length === 2);
  assert.deepEqual(events(), [["started", ANN], ["started", BEN]]);
  // Without a cursor: who is typing, and nothing of what was before.
  const fresh = await call("imessage.presence.typing");
  assert.deepEqual([fresh.observing, fresh.events, fresh.typing.map((p: any) => [p.conversation.id, p.participant, p.since])], [true, [], [[ANN, ANN, new Date(now - 300).toISOString()], [G, BEN, new Date(now - 200).toISOString()]]]);
  // A start that comes after the stop that followed it, a second stop, and a stop of someone who did not type.
  bridge.types(ANN, false, { at: now - 100 });
  bridge.types(ANN, true, { at: now - 150 });
  bridge.types(ANN, false, { at: now - 90 });
  bridge.types(CAT, false);
  await until("the stop", async () => (await listen()).typing.length === 1);
  bridge.types(BEN, false, group);
  await until("the other", async () => (await listen()).typing.length === 0);
  assert.deepEqual(events(), [["started", ANN], ["started", BEN], ["stopped", ANN, "stopped"], ["stopped", BEN, "stopped"]]);
  for (const event of heard) assert.deepEqual(eventSchemaOf(event.type).validate(event), { ok: true, value: event });
  assert.equal(new Set(heard.map((e) => e.id)).size, 4);
  assert.deepEqual([bridge.hints, bridge.inbox.size], [[], 0]);
});

test("whoever waits hears of it when it happens, and messages and typing say nothing of each other", async (t) => {
  const { bridge, h, call, listen, events } = await scene(t);
  const waiting = listen(5000);
  await new Promise((r) => setTimeout(r, 50));
  bridge.message("M1", "written", { sender: ANN, participants: [ME, ANN] });
  bridge.types(ANN);
  const began = Date.now();
  assert.equal((await waiting).typing[0].participant, ANN);
  assert.ok(Date.now() - began < 1000);
  bridge.message("M2", "more", { sender: ANN, participants: [ME, ANN] });
  bridge.message("M3", "hello", { sender: BEN, participants: [ME, BEN] });
  await until("the messages", async () => (await h.call("imessage.events.read")).events.length === 3);
  assert.deepEqual((await listen()).typing.map((p: any) => p.participant), [ANN], "a message is not said to end it, nor to be it");
  assert.deepEqual((await h.call("imessage.events.read")).events.map((e: ImessageEvent) => e.type), ["message.received", "message.received", "message.received"]);
  assert.deepEqual(events(), [["started", ANN]]);
  const stop = new AbortController();
  const cancelled = call("imessage.presence.typing", { cursor: (await listen()).cursor, waitMs: 20_000 }, { signal: stop.signal });
  setTimeout(() => stop.abort(), 50);
  await assert.rejects(cancelled, code("CANCELLED"));
});

test("nobody types for ever: not without another word, and not from the past", async (t) => {
  const { bridge, listen, events } = await scene(t, { typingSeconds: 5 });
  const now = Date.now();
  // Of the past, as after a reconnection: over, or nearly. Without a time, it is now.
  bridge.types(CAT, true, { at: now - 6000 });
  bridge.types(ANN, true, { at: now - 4500 });
  bridge.types(BEN, true, { at: null });
  await until("two", async () => (await listen()).typing.length === 2);
  assert.ok((await listen()).typing.every((p: any) => Date.parse(p.expiresAt) <= Date.now() + 5000));
  await until("Ann to be over", async () => (await listen()).typing.length === 1, 2000);
  assert.deepEqual(events(), [["started", ANN], ["started", BEN], ["stopped", ANN, "expired"]]);
  // Said again: it lasts from then.
  await new Promise((r) => setTimeout(r, 1500));
  bridge.types(BEN);
  await new Promise((r) => setTimeout(r, 3700));
  assert.equal((await listen()).typing.length, 1);
  await until("Ben to be over", async () => (await listen()).typing.length === 0, 3000);
  assert.deepEqual(events().slice(3), [["stopped", BEN, "expired"]]);
});

test("nobody types on a connection that is gone, whichever of the two it is", async (t) => {
  const { bridge, listen, events, h } = await scene(t);
  bridge.types(ANN);
  await until("Ann", async () => (await listen()).typing.length === 1);
  bridge.connected = false;
  bridge.say();
  const away = await until("Apple to be gone", async () => { const p = await listen(); return !p.observing && p; });
  assert.deepEqual([away.typing, events().at(-1)], [[], ["stopped", ANN, "disconnected"]]);
  bridge.connected = true;
  bridge.say();
  assert.equal((await until("Apple", async () => { const p = await listen(); return p.observing && p; })).typing.length, 0);
  const last = { guid: "ANN-2", at: Date.now() };
  bridge.types(ANN, true, last);
  await until("Ann again", async () => (await listen()).typing.length === 1);
  await bridge.down();
  await until("the bridge to be gone", async () => !(await listen()).observing);
  assert.deepEqual([(await listen()).typing, events().at(-1)], [[], ["stopped", ANN, "disconnected"]]);
  await bridge.up();
  await until("the bridge", async () => (await listen()).observing);
  // A bridge that was killed can say again what it had said.
  bridge.types(ANN, true, last);
  bridge.types(BEN);
  await until("Ben", async () => (await listen()).typing.length === 1);
  assert.equal(events().length, 5);
  assert.deepEqual((await h.call("imessage.events.read")).events, []);
});

test("subscribers hear of typing, and no log keeps it", async (t) => {
  const log = new MemoryEventLog();
  const { bridge, h, call } = await scene(t, { eventLog: withoutPresence(log) });
  const heard: string[] = [];
  h.application.subscribe("imessage.presence.typing.started", (event: any) => { heard.push(event.payload.data.participant); });
  // A client that subscribes over the network needs what the event asks for.
  const asks = Object.fromEntries((h.application.manifest() as any).events.map((e: any) => [e.name, e.authorization]));
  assert.deepEqual([asks["imessage.presence.typing.started"], asks["imessage.presence.typing.stopped"], asks["imessage.message.read"]], [["imessage.presence.typing"], ["imessage.presence.typing"], ["imessage.receive"]]);
  const stop = new AbortController();
  const errors: unknown[] = [];
  let failures = 1;
  const running = publishImessagePresence({
    account: "support", read: (input) => call("imessage.presence.typing", input), signal: stop.signal, retryMs: 10, onError: (e) => errors.push(e),
    emit: async (event) => { if (failures-- > 0) throw new Error("no"); await h.application.emit(event as never); }
  });
  await new Promise((r) => setTimeout(r, 100));
  bridge.types(ANN);
  await until("the failure", () => errors.length === 1);
  bridge.types(BEN);
  await until("Ben", () => heard.length === 1);
  await h.application.emit({ name: "imessage.message.delivered", version: 1, payload: { id: "e", provider: "imessage", account: "support", at: ISO, type: "message.delivered", data: { message: M, by: ANN } } } as never);
  stop.abort();
  await running;
  assert.deepEqual(heard, [BEN], "what could not be told then is not told later");
  assert.deepEqual(log.read(undefined, 10).entries.map((e) => e.event.event.name), ["imessage.message.delivered"]);
});

test("an account of one tenant types to nobody of another", async (t) => {
  const { bridge, h, listen } = await scene(t, { tenant: "acme" });
  bridge.receipts.set(M, sent());
  bridge.types(ANN);
  await until("Ann", async () => (await listen()).typing.length === 1);
  for (const who of [{ tenant: "globex" }, {}]) {
    for (const [name, input] of [["messages.delivery", { message: M }], ["messages.read.receipts", { message: M }], ["messages.read.mark", { conversation: ANN, message: M }], ["presence.typing", {}], ["presence.typing.start", { conversation: ANN }]] as const) await assert.rejects(h.call(`imessage.${name}`, { account: "support", ...input }, { ...who, ...(/mark|start/.test(name) ? { key: "k" } : {}) }), code("NOT_FOUND"), name);
  }
  assert.deepEqual(bridge.hints, []);
});

test("each of them may be missing by itself, and the rest goes on as it was", async (t) => {
  const { bridge, h, call, account } = await scene(t);
  bridge.receipts.set(M, sent());
  const calls: Record<string, () => Promise<unknown>> = {
    delivery: () => call("imessage.messages.delivery", { message: M }), "read.receipts": () => call("imessage.messages.read.receipts", { message: M }), "read.mark": () => call("imessage.messages.read.mark", { conversation: ANN, message: M }),
    typing: () => call("imessage.presence.typing"), "typing.send": () => call("imessage.presence.typing.start", { conversation: ANN })
  };
  const every = [...bridge.acts!];
  let n = 0;
  const ordinary = async () => {
    await call("imessage.messages.send", { to: ["ann@example.test"], text: "still here" }, { key: `s${(n += 1)}` });
    await call("imessage.messages.react", { conversation: ANN, message: M, reaction: "like" }, { key: `r${n}` });
    assert.equal((await call("imessage.conversations.get", { conversation: G })).name, "Trip");
    bridge.message(`O${n}`, "ordinary");
    await until("the message", async () => (await h.call("imessage.events.read")).events.some((e: ImessageEvent) => e.data["id"] === `O${n}`));
  };
  assert.deepEqual(Object.keys(calls), NEW);
  for (const missing of NEW) {
    bridge.acts = every.filter((what) => what !== missing);
    bridge.say();
    await until("it to be said", async () => (await account()).interactions[missing] === "unavailable");
    for (const [what, ask] of Object.entries(calls)) {
      if (what === missing) await assert.rejects(ask(), (e) => code("imessage.NOT_OFFERED")(e) && (e as Refused).details["account"] === "support", what);
      else await ask();
    }
  }
  await ordinary();
  // What was heard is there also while Apple is not. What would have to be said now is not said later.
  bridge.acts = every;
  bridge.connected = false;
  bridge.say();
  await until("it to be away", async () => (await account()).state === "disconnected");
  assert.deepEqual(NEW.map((what) => what), Object.keys((await account()).interactions).slice(4));
  assert.deepEqual(Object.values((await account()).interactions).slice(4), ["available", "available", "disconnected", "disconnected", "disconnected"]);
  await calls["delivery"]!();
  const hints = bridge.hints.length;
  for (const what of ["read.mark", "typing.send"]) await assert.rejects(calls[what]!(), code("imessage.UNAVAILABLE"));
  // One from before all of this.
  await bridge.down();
  [bridge.acts, bridge.connected] = [["react", "reply", "edit", "unsend"], true];
  await bridge.up();
  await until("the earlier one", async () => (await account()).state === "connected");
  assert.deepEqual(Object.values((await account()).interactions).slice(4), Array(5).fill("unavailable"));
  for (const ask of Object.values(calls)) await assert.rejects(ask(), code("imessage.NOT_OFFERED"));
  await ordinary();
  assert.equal(bridge.hints.length, hints);
});
