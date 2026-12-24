/** Reactions, replies, edits and taking back, against a stand-in for the bridge. Nothing here is evidence about iMessage itself. */
import { test, type TestContext } from "node:test";
import assert from "node:assert/strict";
import { eventSchemaOf, messageId, type ImessageEvent } from "../src/index.js";
import { FakeBridge } from "./support/bridge.js";
import { ALL, host, Refused, until } from "./support/host.js";

const ANN = "mailto:ann@example.test";
const G = "group:G1";
const [HERS, MINE] = ["11111111-1111-4111-8111-111111111111", "22222222-2222-4222-8222-222222222222"];
const KINDS = ["react", "reply", "edit", "unsend"] as const;
const how = { react: { reaction: "like" }, reply: { text: "a private answer" }, edit: { text: "a private text" }, unsend: {} };
const code = (expected: string) => (e: unknown) => e instanceof Refused && e.code === expected;

async function scene(t: TestContext, prepare: (bridge: FakeBridge) => void = () => undefined) {
  const bridge = new FakeBridge();
  prepare(bridge);
  await bridge.up();
  bridge.knows(ANN, [ANN]);
  bridge.knows(G, [ANN, "tel:+15550100001"], { name: "Trip" });
  const h = await host({ support: { socket: bridge.socket } });
  t.after(async () => { await h.close(); await bridge.leave(); });
  const account = async () => (await h.call("imessage.accounts.list", {})).items[0];
  await until("the bridge", async () => (await account()).handle);
  let n = 0;
  const act = (what: (typeof KINDS)[number], input: object = {}, o: object = {}) => h.call(`imessage.messages.${what}`, { account: "support", conversation: ANN, message: MINE, ...how[what], ...input }, { key: `k${(n += 1)}`, ...o });
  return { bridge, h, act, account };
}

test("does each to the one message, once per key, and says what Apple took", async (t) => {
  const { bridge, h, act } = await scene(t);
  const id = (key: string, capability: string) => messageId({ principalId: "ada", idempotencyKey: key, account: "support", capability: capability as never });
  const done = await act("react", { message: HERS }, { key: "same" });
  assert.deepEqual(done, { id: id("same", "imessage.messages.react"), account: "support", message: HERS, conversation: { id: ANN, kind: "direct", participants: [ANN] }, at: "2025-10-09T08:53:20.000Z", status: "accepted" });
  assert.deepEqual(await act("react", { message: HERS }, { key: "same" }), done);
  await act("react", { message: HERS, conversation: "Ann@example.test", reaction: "emoji", emoji: "👩🏽‍🚀" });
  await act("react", { message: HERS, reaction: "love", remove: true });
  const edited = await act("edit", { conversation: G, text: "better" }, { key: "same" });
  await act("unsend");
  assert.notEqual(edited.id, done.id, "one key of one caller, two acts");
  assert.equal(edited.conversation.id, G);
  assert.deepEqual(bridge.acted.map(({ do: what, conversation, message, reaction, emoji, remove, text }) => [what, conversation, message, reaction ?? text, emoji, remove]), [
    ["react", ANN, HERS, "like", undefined, false], ["react", ANN, HERS, "emoji", "👩🏽‍🚀", false], ["react", ANN, HERS, "love", undefined, true], ["edit", G, MINE, "better", undefined, undefined], ["unsend", ANN, MINE, undefined, undefined, undefined]
  ]);
  assert.equal(bridge.sends.length, 0, "none of it is a message");
  assert.deepEqual(await h.call("imessage.messages.status", { account: "support", idempotencyKey: "same", capability: "imessage.messages.edit" }), { id: edited.id, status: "accepted" });
  assert.doesNotMatch(h.log.join("\n"), /better|ann@|👩/, "who and what stays out of the log");
  assert.deepEqual((await h.call("imessage.events.read")).events, [], "that Apple took it is no event of what anyone sees");
});

test("a reply is a message that names its parent, and sending without one stays as it was", async (t) => {
  const { bridge, h, act } = await scene(t);
  const direct = await act("reply", { message: HERS }, { key: "r" });
  const group = await act("reply", { message: HERS, conversation: G });
  await h.call("imessage.messages.send", { account: "support", to: ["ann@example.test"], text: "plain" }, { key: "r" });
  assert.deepEqual([direct.message, direct.conversation.id, group.conversation.id], [HERS, ANN, G]);
  assert.deepEqual(bridge.sends.map(({ guid, to, group, replyTo, text }) => [guid, to, group, replyTo, text]), [
    [direct.id, [ANN], undefined, HERS, "a private answer"], [group.id, undefined, G, HERS, "a private answer"],
    [messageId({ principalId: "ada", idempotencyKey: "r", account: "support" }), [ANN], undefined, undefined, "plain"]
  ]);
});

test("asks for nothing that makes no sense, and never for another reaction instead", async (t) => {
  const { bridge, act } = await scene(t);
  for (const input of [{ reaction: "thumbs_up" }, { reaction: "sticker" }, { reaction: "emoji" }, { reaction: "like", emoji: "🦆" }, { reaction: "emoji", emoji: "ok" }, { reaction: "emoji", emoji: "🦆🦆" }, { reaction: "emoji", emoji: "" }]) await assert.rejects(act("react", input), code("INVALID_INPUT"), JSON.stringify(input));
  for (const what of ["reply", "edit"] as const) await assert.rejects(act(what, { text: "" }), code("INVALID_INPUT"));
  await assert.rejects(act("edit", { conversation: "nobody" }), code("INVALID_INPUT"));
  await assert.rejects(act("unsend", {}, { key: "" }), /requires an idempotency key/);
  assert.deepEqual([bridge.acted, bridge.sends], [[], []]);
});

test("each has its own permission, and none comes with sending", async (t) => {
  const { bridge, act } = await scene(t);
  const sender = ["imessage.read", "imessage.send", "imessage.receive"];
  for (const what of KINDS) {
    await assert.rejects(act(what, {}, { permissions: sender }), code("FORBIDDEN"), what);
    await assert.rejects(act(what, {}, { permissions: ALL.filter((p) => p !== `imessage.messages.${what}`) }), code("FORBIDDEN"), what);
    assert.equal((await act(what, {}, { permissions: [`imessage.messages.${what}`] })).status, "accepted", what);
  }
  assert.deepEqual([bridge.acted.length, bridge.sends.length], [3, 1]);
});

test("every refusal has its code, says that nothing happened, and names nobody", async (t) => {
  const { bridge, h, act } = await scene(t);
  const manifest = h.application.manifest() as any;
  const declared = (what: string) => manifest.attributes["appport.integration/1"].capabilities[`imessage.messages.${what}@1`].failures as Array<{ code: string; effect: string }>;
  for (const [said, expected, kinds] of [
    ["unknown_message", "UNKNOWN_MESSAGE", KINDS], ["message_unsent", "MESSAGE_UNSENT", KINDS], ["unknown_conversation", "UNKNOWN_CONVERSATION", KINDS], ["not_a_member", "NOT_A_MEMBER", KINDS], ["not_reachable", "NOT_REACHABLE", KINDS], ["rejected", "REJECTED", KINDS],
    ["not_own_message", "NOT_OWN_MESSAGE", ["edit", "unsend"]], ["unsupported_message", "UNSUPPORTED_MESSAGE", ["edit", "unsend"]], ["too_late", "TOO_LATE", ["edit", "unsend"]], ["edited_too_often", "EDITED_TOO_OFTEN", ["edit"]],
    ["busy", "BUSY", ["react", "edit", "unsend"]], ["unsupported_reaction", "REACTION_NOT_SUPPORTED", ["react"]]
  ] as const) {
    const answer = () => ({ ok: false as const, error: { code: said, message: "so", ...(/reach|reaction/.test(said) ? { handles: [ANN] } : {}) } });
    bridge.onAct = answer;
    bridge.onSend = answer;
    for (const what of kinds) {
      const before = bridge.requests.length;
      const refused = await act(what).then(() => assert.fail(`${what}: ${said}`), (e: Refused) => e);
      assert.equal(refused.code, `imessage.${expected}`, what);
      assert.deepEqual(bridge.requests.slice(before).map((r) => r.do ?? r.type), [what === "reply" ? "send" : what], "nothing else is tried instead");
      assert.equal(refused.details["reason"], undefined, "AppPort Services would pass it on in place of the code");
      assert.deepEqual(refused.details["recipients"], /reach|reaction/.test(said) ? [ANN] : undefined);
      assert.equal(h.records().at(-1)!.outcome, "failed", what);
      assert.equal(declared(what).find((f) => f.code === refused.code)?.effect, "none", `${what} declares ${refused.code}`);
    }
  }
  assert.doesNotMatch(JSON.stringify(h.records()) + h.log.join(), /ann@|private/);
});

test("an outcome that is not known is said to be that, and asking again does nothing", async (t) => {
  const { bridge, h, act } = await scene(t);
  bridge.onAct = () => "vanish";
  await assert.rejects(act("unsend", {}, { key: "u" }), /its outcome is unknown: It may have been sent/);
  assert.equal(bridge.requests.length, 1);
  await bridge.up();
  await until("the bridge again", async () => (await h.call("imessage.accounts.list", {})).items[0].state === "connected");
  assert.equal((await h.verify()).outcome, "unknown");
  const status = () => h.call("imessage.messages.status", { account: "support", idempotencyKey: "u", capability: "imessage.messages.unsend" });
  assert.equal((await status()).status, "unconfirmed");
  await assert.rejects(act("unsend", {}, { key: "u" }), Refused);
  assert.equal(bridge.acted.length, 1);
  bridge.outcomes.set((await status()).id, "accepted");
  assert.equal((await h.verify()).outcome, "succeeded");
});

test("says what can be done with each account, and an account that cannot goes on with everything else", async (t) => {
  const { bridge, h, act, account } = await scene(t, (b) => { b.acts = ["react", "reply"]; });
  const kinds = async () => Object.fromEntries(Object.entries((await account()).interactions).filter(([what]) => KINDS.includes(what as "react")));
  assert.deepEqual(await kinds(), { react: "available", reply: "available", edit: "unavailable", unsend: "unavailable" });
  await assert.rejects(act("edit"), (e) => code("imessage.NOT_OFFERED")(e) && (e as Refused).details["account"] === "support");
  assert.equal((await act("react")).status, "accepted", "one of them does not depend on another");

  bridge.connected = false;
  bridge.say();
  await until("it to be said", async () => (await account()).state === "disconnected");
  assert.deepEqual(await kinds(), { react: "disconnected", reply: "disconnected", edit: "unavailable", unsend: "unavailable" });
  await assert.rejects(act("react"), code("imessage.UNAVAILABLE"));

  // While it runs, what it runs with is replaced by something that knows of none of this.
  await bridge.down();
  await until("it to be gone", async () => (await account()).handle === null);
  assert.deepEqual(Object.values((await account()).interactions), Array(9).fill("disconnected"));
  [bridge.connected, bridge.acts] = [true, undefined];
  await bridge.up();
  await until("the other", async () => (await account()).state === "connected");
  assert.deepEqual(Object.values((await account()).interactions), Array(9).fill("unavailable"));
  const sends = bridge.sends.length;
  for (const what of KINDS) await assert.rejects(act(what), code("imessage.NOT_OFFERED"), what);
  assert.equal(bridge.sends.length, sends, "a reply does not go out as an ordinary message");
  assert.equal((await h.call("imessage.messages.send", { account: "support", to: ["ann@example.test"], text: "still here" }, { key: "s" })).status, "accepted");
  assert.equal((await h.call("imessage.conversations.get", { account: "support", conversation: G })).name, "Trip");
  assert.equal((await h.call("imessage.recipients.resolve", { account: "support", recipients: ["ann@example.test"] })).items[0].reachable, true);
  bridge.message("M1", "and still heard");
  await until("the message", async () => (await h.call("imessage.events.read")).events.length === 1);
});

test("what others do is told of the message it is about, and never as a message", async (t) => {
  const { bridge, h } = await scene(t);
  const conversation = bridge.conversations.get(ANN)!;
  const at = 1_760_000_100_000;
  const about = { sender: ANN, message: MINE, conversation, sentAt: 1_760_000_000_000, at };
  bridge.arrives({ kind: "reaction", guid: "R1", reaction: "love", emoji: null, added: true, part: null, ...about });
  bridge.arrives({ kind: "reaction", guid: "R2", reaction: "emoji", emoji: "🦆", added: false, part: "text", ...about });
  bridge.arrives({ kind: "reaction", guid: "R3", reaction: "sticker", emoji: null, added: true, ...about, conversation: null, sentAt: null });
  bridge.arrives({ kind: "edit", guid: "E1", text: "better", part: null, ...about });
  bridge.arrives({ kind: "edit", guid: "E2", text: null, part: null, ...about });
  bridge.arrives({ kind: "unsend", guid: "U1", whole: true, part: null, text: null, ...about });
  bridge.arrives({ kind: "unsend", guid: "U2", whole: null, part: null, text: null, ...about, conversation: null, sentAt: undefined });
  const { events } = await until("all", async () => { const p = await h.call("imessage.events.read"); return p.events.length === 7 && p; });
  for (const event of events as ImessageEvent[]) assert.deepEqual(eventSchemaOf(event.type).validate(event), { ok: true, value: event });
  const base = (id: string) => ({ id, message: MINE, sender: ANN, conversation: { id: ANN, kind: "direct", participants: [ANN] }, sentAt: "2025-10-09T08:53:20.000Z" });
  assert.deepEqual(events.map((e: ImessageEvent) => [e.type, e.at, e.data]), [
    ["message.reaction", { ...base("R1"), reaction: "love", added: true }], ["message.reaction", { ...base("R2"), part: "text", reaction: "emoji", emoji: "🦆", added: false }], ["message.reaction", { id: "R3", message: MINE, sender: ANN, reaction: "sticker", added: true }],
    ["message.edited", { ...base("E1"), text: "better" }], ["message.edited", base("E2")], ["message.unsent", { ...base("U1"), whole: true }], ["message.unsent", { id: "U2", message: MINE, sender: ANN }]
  ].map(([type, data]) => [type, "2025-10-09T08:55:00.000Z", data]));
  assert.equal(new Set(events.map((e: ImessageEvent) => e.id)).size, 7);
});

test("what was taken back is not handed over any more, also when it waits here already", async (t) => {
  const { bridge, h } = await scene(t);
  bridge.message("M1", "regretted", { subject: "S", attachments: [{ id: "a1", name: "secret.png", mimeType: "image/png", size: 3 }] });
  bridge.message("M2", "kept");
  bridge.arrives({ kind: "edit", guid: "E1", text: "regretted too", part: null, sender: ANN, message: "M1", conversation: null });
  const before = await until("all", async () => { const p = await h.call("imessage.events.read"); return p.events.length === 3 && p; });
  bridge.redacts(1, { text: "", subject: null, attachments: [], unsent: 1_760_000_100_000 });
  bridge.redacts(3, { text: "", unsent: 1_760_000_100_000 });
  bridge.arrives({ kind: "unsend", guid: "U1", whole: true, part: null, sender: ANN, message: "M1", conversation: null });
  // Whoever has read them and not said so reads them again, under the same ids.
  const { events } = await until("the last", async () => { const p = await h.call("imessage.events.read"); return p.events.length === 4 && p; });
  assert.deepEqual(events.slice(0, 3).map((e: ImessageEvent) => e.id), before.events.map((e: ImessageEvent) => e.id));
  assert.deepEqual([events[0].data.text, events[0].data.unsentAt, events[0].data.attachments, events[1].data.text, events[2].type, events[2].data.text], ["", "2025-10-09T08:55:00.000Z", [], "kept", "message.edited", undefined]);
  assert.doesNotMatch(JSON.stringify(events), /regretted|secret|"S"/);
  for (const event of events as ImessageEvent[]) assert.deepEqual(eventSchemaOf(event.type).validate(event), { ok: true, value: event });
});
