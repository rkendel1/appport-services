/** Conversations and groups, against a stand-in for the bridge. Nothing here is evidence about iMessage itself. */
import { test, type TestContext } from "node:test";
import assert from "node:assert/strict";
import { eventSchemaOf, messageId, type ImessageEvent } from "../src/index.js";
import { FakeBridge } from "./support/bridge.js";
import { ALL, host, Refused, until, type CallOptions } from "./support/host.js";

const code = (expected: string) => (e: unknown) => e instanceof Refused && e.code === expected;
const [ANN, BEN, CAT, DAN] = ["mailto:ann@example.test", "tel:+15550100001", "mailto:cat@example.test", "mailto:dan@example.test"] as const;
const [TRIP, PAIR] = ["group:GID-Trip", "group:GID-Pair"];

async function scene(t: TestContext, tenant?: string) {
  const bridge = await new FakeBridge().up();
  const h = await host({ support: { socket: bridge.socket, ...(tenant ? { tenant } : {}) } });
  t.after(async () => { await h.close(); await bridge.leave(); });
  await until("the bridge", async () => (await h.call("imessage.accounts.list", {}, tenant ? { tenant } : {})).items[0].handle);
  bridge.knows(TRIP, [ANN, BEN, CAT], { name: "Trip", version: 4 });
  bridge.knows(ANN, [ANN], { last: null });
  bridge.knows(PAIR, [ANN, BEN]);
  const call = (name: string, input: object = {}, o: CallOptions = {}) => h.call(`imessage.${name}`, { account: "support", ...input }, { ...(tenant ? { tenant } : {}), ...o });
  return { bridge, h, call };
}

test("lists what the account's device has seen, says that it is no more than that, and keeps who is in them apart", async (t) => {
  const { bridge, call } = await scene(t);
  const all = await call("conversations.list");
  assert.deepEqual(all, {
    coverage: "observed", since: "2025-06-15T15:06:40.000Z",
    items: [
      { id: TRIP, kind: "group", name: "Trip", participantCount: 3, member: true, photo: false, firstSeenAt: "2025-08-12T12:00:00.000Z", lastMessageAt: "2025-10-09T08:53:20.000Z", details: { groupId: "GID-Trip", version: 4 } },
      { id: ANN, kind: "direct", participantCount: 1, member: true, photo: false, firstSeenAt: "2025-08-12T12:00:00.000Z", details: {} },
      { id: PAIR, kind: "group", participantCount: 2, member: true, photo: false, firstSeenAt: "2025-08-12T12:00:00.000Z", lastMessageAt: "2025-10-09T08:53:20.000Z", details: { groupId: "GID-Pair", version: 0 } }
    ]
  });
  assert.doesNotMatch(JSON.stringify(all.items.filter((c: any) => c.kind === "group")), /example\.test|1555/);
  const first = await call("conversations.list", { limit: 2 });
  assert.deepEqual([...first.items, ...(await call("conversations.list", { limit: 2, cursor: first.cursor })).items], all.items);
  assert.deepEqual((await call("conversations.list", { kind: "direct" })).items.map((c: any) => c.id), [ANN]);
  assert.deepEqual(await call("conversations.get", { conversation: TRIP }), all.items[0]);
  // A way to ask for someone would tell who is in a group.
  await assert.rejects(call("conversations.list", { participant: ANN }), code("INVALID_INPUT"));

  bridge.knows("group:GID-Odd", [ANN, "urn:biz:4a5b"], { member: false });
  assert.deepEqual(await call("conversations.participants", { conversation: "group:GID-Odd" }), {
    conversation: "group:GID-Odd", member: false,
    items: [{ handle: ANN, address: "ann@example.test", kind: "email" }, { handle: "urn:biz:4a5b", address: "urn:biz:4a5b", kind: "other" }]
  });
  assert.deepEqual((await call("conversations.participants", { conversation: TRIP })).items[2], { handle: BEN, address: "+15550100001", kind: "phone" });

  // By a number as people write it, an address, or a handle that is neither.
  for (const [participant, handle, where] of [["+1 (555) 010-0001", BEN, [TRIP, PAIR]], ["Ann@Example.test", ANN, [TRIP, ANN, PAIR, "group:GID-Odd"]], ["urn:biz:4a5b", "urn:biz:4a5b", ["group:GID-Odd"]]] as const) {
    const found = await call("participants.get", { participant });
    assert.deepEqual([found.participant.handle, found.conversations.map((c: any) => c.id), found.coverage], [handle, where, "observed"]);
  }
  await assert.rejects(call("participants.get", { participant: DAN }), code("imessage.UNKNOWN_CONVERSATION"));
  for (const name of ["conversations.get", "conversations.participants"]) await assert.rejects(call(name, { conversation: "group:NOBODY" }), code("imessage.UNKNOWN_CONVERSATION"));
  await bridge.down();
  await assert.rejects(call("conversations.list"), code("imessage.UNAVAILABLE"));
});

test("writes into a conversation, whoever is in it, or to people, and not both", async (t) => {
  const { bridge, call } = await scene(t);
  const send = (input: object, key: string) => call("messages.send", { text: "hi", ...input }, { key });
  assert.deepEqual((await send({ conversation: TRIP }, "a")).conversation, { id: TRIP, kind: "group", participants: [ANN, CAT, BEN].sort(), name: "Trip" });
  assert.deepEqual((await send({ conversation: ANN }, "b")).conversation, { id: ANN, kind: "direct", participants: [ANN] });
  assert.deepEqual(bridge.sends.map((s) => [s.group, s.to]), [[TRIP, undefined], [undefined, [ANN]]]);
  for (const bad of [{}, { to: [ANN], conversation: TRIP }, { conversation: "urn:biz:4a5b" }]) await assert.rejects(send(bad, "c"), code("INVALID_INPUT"));
  for (const [said, expected] of [["unknown_conversation", "imessage.UNKNOWN_CONVERSATION"], ["not_a_member", "imessage.NOT_A_MEMBER"]] as const) {
    bridge.onSend = () => ({ ok: false, error: { code: said, message: "no" } });
    await assert.rejects(send({ conversation: TRIP }, said), code(expected));
  }
  assert.equal(bridge.sends.length, 2);
});

test("a group of one other person is one still, and no conversation is named after who is in it", async (t) => {
  const { bridge, h } = await scene(t);
  bridge.message("M1", "last one here", { participants: ["mailto:me@example.test", ANN], sender: ANN, group: "GID-Pair", direct: false });
  bridge.message("M2", "just you", { participants: ["mailto:me@example.test", ANN], sender: ANN, group: "GID-Ann", direct: true });
  bridge.message("M3", "of an earlier bridge", { participants: ["mailto:me@example.test", ANN, BEN], sender: ANN });
  const { events } = await until("all", async () => { const p = await h.call("imessage.events.read"); return p.events.length === 3 && p; });
  assert.deepEqual(events.map((e: ImessageEvent) => [(e.data["conversation"] as any).id, (e.data["conversation"] as any).kind]), [[PAIR, "group"], [ANN, "direct"], ["group:unknown", "group"]]);
});

test("begins a group with its first message, once per key, and a new one each time", async (t) => {
  const { bridge, call } = await scene(t);
  const input = { participants: ["ann@example.test", "+15550100001", "Ann@example.test"], name: "Plan", text: "hello both" };
  const made = await call("groups.create", input, { key: "k" });
  const id = messageId({ principalId: "ada", idempotencyKey: "k", account: "support", capability: "imessage.groups.create" });
  assert.deepEqual(made, { id, account: "support", conversation: { id: "group:GROUP-1", kind: "group", participants: [ANN, BEN], name: "Plan" }, at: "2025-10-09T08:53:20.000Z", status: "accepted" });
  assert.deepEqual(await call("groups.create", input, { key: "k" }), made);
  // The same key of another capability is another act.
  await call("messages.send", { to: [ANN, BEN], text: "hello both" }, { key: "k" });
  assert.deepEqual(bridge.sends.map((s) => [s.guid === id, s.new, s.name, s.to]), [[true, true, "Plan", [ANN, BEN]], [false, undefined, undefined, [ANN, BEN]]]);
  bridge.outcomes.set(id, "accepted");
  assert.equal((await call("messages.status", { idempotencyKey: "k", capability: "imessage.groups.create" })).status, "accepted");
  assert.equal((await call("messages.status", { idempotencyKey: "k" })).status, "not_sent");
  for (const bad of [{ participants: [ANN] }, { participants: [ANN, "ann@example.test"] }, { participants: [ANN, "me@example.test", BEN] }, { text: "" }, { text: undefined }]) await assert.rejects(call("groups.create", { ...input, ...bad }, { key: "bad" }), code("INVALID_INPUT"), JSON.stringify(bad));
  assert.equal(bridge.sends.length, 2);
});

test("adds and removes people, once per key, also after everything but the bridge was restarted", async (t) => {
  const { bridge, h, call } = await scene(t);
  const added = await call("groups.participants.add", { conversation: TRIP, participants: ["dan@example.test"] }, { key: "k" });
  assert.deepEqual(added, { id: messageId({ principalId: "ada", idempotencyKey: "k", account: "support", capability: "imessage.groups.participants.add" }), account: "support", conversation: { id: TRIP, kind: "group", participants: [ANN, BEN, CAT, DAN].sort(), name: "Trip" }, added: [DAN], removed: [], at: "2025-10-09T08:53:20.000Z", status: "accepted" });
  const removed = await call("groups.participants.remove", { conversation: TRIP, participants: [ANN, "+15550100001"] }, { key: "k" });
  assert.deepEqual([removed.removed, removed.added, removed.conversation.participants], [[ANN, BEN], [], [CAT, DAN]]);
  assert.deepEqual(bridge.changes.map((c) => [c.group, c.from, c.to]), [[TRIP, [ANN, CAT, BEN].sort(), [ANN, BEN, CAT, DAN].sort()], [TRIP, [ANN, BEN, CAT, DAN].sort(), [CAT, DAN]]]);

  // The host has forgotten the key. The bridge has not, and Dan is in the group now.
  const again = await host({ support: { socket: bridge.socket } });
  t.after(() => again.close());
  await until("the bridge", async () => (await again.call("imessage.accounts.list")).items[0].handle);
  const repeated = await again.call("imessage.groups.participants.add", { account: "support", conversation: TRIP, participants: ["dan@example.test"] }, { key: "k" });
  assert.deepEqual([repeated.id, repeated.added, bridge.changes.length], [added.id, [DAN], 2]);
  assert.doesNotMatch(JSON.stringify([h.records(), h.log, again.log]), /example\.test|1555|GID/, "who, and in which group, is in no log and no record");
});

test("refuses what Apple would not allow, or what the group is not, before anything is begun", async (t) => {
  const { bridge, h, call } = await scene(t);
  bridge.knows("group:GID-Four", [ANN, BEN, CAT]);
  bridge.knows("group:GID-Two", [ANN]);
  bridge.knows("group:GID-Left", [ANN, BEN, CAT], { member: false });
  bridge.knows("group:GID-Full", Array.from({ length: 31 }, (_, i) => `mailto:p${i}@example.test`));
  const [add, remove] = (["add", "remove"] as const).map((how) => (conversation: string, participants: string[]) => call(`groups.participants.${how}`, { conversation, participants }, { key: "k" })) as [any, any];
  for (const [attempt, expected] of [
    [() => add(ANN, [BEN]), "imessage.NOT_A_GROUP"], [() => remove("group:GID-Left", [ANN]), "imessage.NOT_A_MEMBER"],
    [() => add(TRIP, [DAN, ANN]), "imessage.ALREADY_IN_GROUP"], [() => remove(TRIP, [ANN, DAN]), "imessage.NOT_IN_GROUP"],
    // With the account: two people, three, 32.
    [() => add("group:GID-Two", [BEN]), "imessage.GROUP_TOO_SMALL"], [() => remove(PAIR, [ANN]), "imessage.GROUP_TOO_SMALL"], [() => remove("group:GID-Four", [ANN, BEN]), "imessage.GROUP_TOO_SMALL"],
    [() => add("group:GID-Full", [ANN]), "imessage.GROUP_TOO_LARGE"], [() => add("group:NOBODY", [ANN]), "imessage.UNKNOWN_CONVERSATION"],
    [() => remove(TRIP, ["me@example.test"]), "INVALID_INPUT"], [() => add(TRIP, []), "INVALID_INPUT"], [() => add(TRIP, ["Dan"]), "INVALID_INPUT"]
  ] as Array<[() => Promise<unknown>, string]>) await assert.rejects(attempt(), code(expected), expected);
  await assert.rejects(add(TRIP, [DAN, ANN]), (e) => String((e as Refused).details["participants"]) === ANN, "it says who");
  assert.deepEqual([bridge.changes, h.records()], [[], []]);
  await add(PAIR, [CAT]);
  await assert.rejects(call("groups.participants.add", { conversation: TRIP, participants: [DAN] }), "without an idempotency key");

  // What only the bridge can see.
  for (const said of ["busy", "changed"]) {
    bridge.onChange = () => ({ ok: false, error: { code: said, message: "no" } });
    await assert.rejects(call("groups.participants.add", { conversation: TRIP, participants: [DAN] }, { key: said }), code("imessage.BUSY"));
    assert.equal(h.records().at(-1)!.outcome, "failed");
  }
  bridge.onChange = () => ({ ok: false, error: { code: "not_reachable", message: "no", handles: [DAN] } });
  await assert.rejects(call("groups.participants.add", { conversation: TRIP, participants: [DAN] }, { key: "n" }), (e) => code("imessage.NOT_REACHABLE")(e) && String((e as Refused).details["recipients"]) === DAN);
});

test("a change that Apple did not answer is not claimed, and not made again", async (t) => {
  const { bridge, h, call } = await scene(t);
  bridge.onChange = () => "vanish";
  const add = (caller = h) => caller.call("imessage.groups.participants.add", { account: "support", conversation: TRIP, participants: [DAN] }, { key: "k" });
  await assert.rejects(add(), (e) => e instanceof Refused && /may have been sent/.test(e.message));
  assert.equal(h.records().at(-1)!.outcome, "unknown");
  await bridge.up();
  await until("the bridge", async () => (await h.call("imessage.accounts.list")).items[0].state === "connected");
  assert.equal((await call("messages.status", { idempotencyKey: "k", capability: "imessage.groups.participants.add" })).status, "unconfirmed");
  assert.equal((await h.verify()).outcome, "unknown");
  const again = await host({ support: { socket: bridge.socket } });
  t.after(() => again.close());
  await until("the bridge", async () => (await again.call("imessage.accounts.list")).items[0].handle);
  await assert.rejects(add(again), (e) => e instanceof Refused && /may have been sent/.test(e.message));
  assert.equal(bridge.changes.length, 1);
});

test("reading conversations, reading who is in them, beginning a group and changing one are each their own permission", async (t) => {
  const { bridge, call } = await scene(t);
  const needs: Array<[string, object, string[]]> = [
    ["conversations.list", {}, ["imessage.conversations.read"]], ["conversations.get", { conversation: TRIP }, ["imessage.conversations.read"]],
    ["conversations.participants", { conversation: TRIP }, ["imessage.participants.read"]], ["participants.get", { participant: ANN }, ["imessage.conversations.read", "imessage.participants.read"]],
    ["recipients.resolve", { recipients: [ANN] }, ["imessage.recipients.resolve"]], ["groups.create", { participants: [ANN, BEN], text: "x" }, ["imessage.groups.create", "imessage.send"]],
    ["groups.participants.add", { conversation: TRIP, participants: [DAN] }, ["imessage.groups.modify"]], ["groups.participants.remove", { conversation: TRIP, participants: [ANN] }, ["imessage.groups.modify"]]
  ];
  for (const [name, input, permissions] of needs) {
    for (const missing of permissions) await assert.rejects(call(name, input, { ...(/^groups/.test(name) ? { key: `${name}${missing}` } : {}), permissions: ALL.filter((p) => p !== missing) }), code("FORBIDDEN"), `${name} without ${missing}`);
  }
  assert.deepEqual([bridge.sends, bridge.changes], [[], []]);
  for (const [name, input, permissions] of needs) await call(name, input, { ...(/^groups/.test(name) ? { key: name } : {}), permissions });
  // Someone who may write, and no more, can answer in a group, and cannot see or change it.
  await call("messages.send", { conversation: TRIP, text: "x" }, { key: "s", permissions: ["imessage.send"] });
});

test("another tenant's conversations do not exist", async (t) => {
  const { bridge, h: only, call } = await scene(t, "acme");
  assert.equal((await call("conversations.list")).items.length, 3);
  await only.close();
  const other = await new FakeBridge("mailto:other@example.test").up();
  const h = await host({ support: { socket: bridge.socket, tenant: "acme" }, theirs: { socket: other.socket, tenant: "globex" } });
  t.after(async () => { await h.close(); await other.leave(); });
  await until("the other", async () => (await h.call("imessage.accounts.list", {}, { tenant: "globex" })).items[0].handle);
  assert.deepEqual((await h.call("imessage.conversations.list", { account: "theirs" }, { tenant: "globex" })).items, []);
  await assert.rejects(h.call("imessage.conversations.get", { account: "theirs", conversation: TRIP }, { tenant: "globex" }), code("imessage.UNKNOWN_CONVERSATION"), "one account does not know another's");
  for (const [name, input] of [["conversations.list", {}], ["conversations.get", { conversation: TRIP }], ["conversations.participants", { conversation: TRIP }], ["participants.get", { participant: ANN }], ["messages.send", { conversation: TRIP, text: "x" }], ["groups.create", { participants: [ANN, BEN], text: "x" }], ["groups.participants.add", { conversation: TRIP, participants: [DAN] }], ["groups.participants.remove", { conversation: TRIP, participants: [ANN] }]] as const)
    for (const who of [{ tenant: "globex" }, {}]) await assert.rejects(h.call(`imessage.${name}`, { account: "support", ...input }, { ...(/^groups|send$/.test(name) ? { key: `x${name}` } : {}), ...who }), code("NOT_FOUND"), name);
  assert.deepEqual([bridge.sends, bridge.changes], [[], []]);
});

test("what is new about a conversation comes as an event, as its schema says, and is released like any other", async (t) => {
  const { bridge, h } = await scene(t);
  const trip = bridge.conversations.get(TRIP)!;
  bridge.news("discovered", trip, { source: "message" });
  bridge.news("participant", trip, { handle: ANN });
  bridge.news("updated", { ...trip, name: null }, { changed: ["name", "photo"], previousName: "Trip" });
  bridge.news("members", { ...trip, participants: [ANN, BEN], version: 5, member: false }, { added: [], removed: [CAT, "mailto:me@example.test"] });
  const page = await until("all", async () => { const p = await h.call("imessage.events.read"); return p.events.length === 4 && p; });
  for (const event of page.events as ImessageEvent[]) assert.deepEqual(eventSchemaOf(event.type).validate(event), { ok: true, value: event });
  const about = { conversation: { id: TRIP, kind: "group", participants: [ANN, CAT, BEN].sort(), name: "Trip" }, member: true, source: "change", by: "tel:+15550100", details: { groupId: "GID-Trip", version: 4 } };
  const { name: _, ...unnamed } = about.conversation;
  assert.deepEqual(page.events.map((e: ImessageEvent) => [e.type, e.account, e.at, e.data]), [
    ["conversation.discovered", { ...about, source: "message" }], ["participant.discovered", { ...about, participant: { handle: ANN, address: "ann@example.test", kind: "email" } }],
    ["conversation.updated", { ...about, conversation: unnamed, changed: ["name", "photo"], previousName: "Trip" }],
    ["conversation.members.changed", { ...about, conversation: { ...about.conversation, participants: [ANN, BEN] }, member: false, details: { groupId: "GID-Trip", version: 5 }, added: [], removed: [CAT, "mailto:me@example.test"] }]
  ].map(([type, data]) => [type, "support", "2025-10-09T08:53:20.000Z", data]));
  assert.equal(new Set(page.events.map((e: ImessageEvent) => e.id)).size, 4);
  await bridge.down();
  await until("the loss", async () => (await h.call("imessage.accounts.list")).items[0].state === "disconnected");
  await bridge.up();
  await until("the bridge", async () => (await h.call("imessage.accounts.list")).items[0].state === "connected");
  assert.deepEqual((await h.call("imessage.events.read")).events, page.events, "not confirmed: the same again, under the same ids");
  await h.call("imessage.events.read", { cursor: page.cursor });
  await until("their release", () => bridge.inbox.size === 0);
});
