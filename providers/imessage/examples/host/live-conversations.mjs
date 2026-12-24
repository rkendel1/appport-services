/**
 * The same path as conversations.test.mjs, with a real Apple account and three people who take part. It sends real
 * iMessages and puts them into a group, so it asks before the first one, and it is never part of CI.
 *
 *   BRIDGE=/path/to/appport-imessage-bridge STATE=~/.imsg RECIPIENT=+15550100 SECOND=ann@example.com THIRD=+15550101 node live-conversations.mjs
 *
 * STATE and RECIPIENT as for live.mjs, which should have succeeded before. All three have agreed to it, have an iPhone at
 * hand, and can be asked what they see: Apple confirms that it took a change of a group, not that a device followed it.
 *
 * Prints one line of JSON per step, without names, content or people: keep that as the evidence.
 */
import { live } from "./support.mjs";

const [SECOND, THIRD] = ["SECOND", "THIRD"].map((name) => process.env[name] ?? (console.error(`${name} is not set. See the top of the file.`), process.exit(64)));

await live("host.mjs", async ({ recipient, ask, tell, step, client, connected, bridge, next, seen }) => {
  const word = Math.random().toString(36).slice(2, 7);
  const call = (name, input = {}, key) => client().call(`imessage.${name}`, { account: "support", ...input }, key ? { idempotencyKey: `live-${word}-${key}` } : undefined);
  const event = (name, more = () => true) => (e) => e.event.name === `imessage.${name}` && more(e.payload.data);
  const yes = async (question) => (await ask(`${question} Type yes or no.`)) === "yes";

  const before = await call("conversations.list");
  step("2. what this device has seen so far", { conversations: before.items.length, since: before.since });
  const { items } = await call("recipients.resolve", { recipients: [recipient, SECOND, THIRD] });
  step("3. recipients, by number and by address", { ok: items.every((i) => i.reachable), kinds: items.map((i) => i.handle.split(":")[0]) });
  if (!items.every((i) => i.reachable)) throw new Error("not everyone has iMessage");
  const [first, second, third] = items.map((i) => i.handle);

  const sent = await call("messages.send", { to: [recipient], text: `AppPort test ${word}. A group comes next.` }, "direct");
  const { items: [person] } = await call("conversations.participants", { conversation: sent.conversation.id });
  step("4. message to one person, and the conversation with them", { ok: person.handle === first, message: sent.id, kind: sent.conversation.kind });

  const made = await call("groups.create", { participants: [first, second], name: `AppPort test ${word}`, text: "Please answer in this group with anything." }, "create");
  const conversation = made.conversation.id;
  await next("the new group", event("conversation.discovered", (d) => d.conversation.id === conversation), 1);
  step("5. a group of three, accepted by Apple", { message: made.id });
  tell("Please ask one of them to answer in the new group (5 minutes).");
  const answer = await next("the answer", (e) => e.event.name === "imessage.message.received", 5);
  step("6. an iPhone's answer belongs to the same group", { ok: answer.payload.data.conversation.id === conversation, event: answer.eventId });

  await call("groups.participants.add", { conversation, participants: [third] }, "add");
  step("7. the third person added, accepted by Apple and seen on the devices", { ok: await yes("Is the third person in the group on their iPhones, for all three?"), saidBy: "the people" });
  tell("Please ask one of them to give the group another name (5 minutes).");
  const named = await next("the name", event("conversation.updated", (d) => d.conversation.id === conversation && d.source === "change"), 5);
  step("8. a name given on an iPhone", { event: named.eventId, changed: named.payload.data.changed });

  await call("groups.participants.remove", { conversation, participants: [third] }, "remove");
  step("9. the third person removed, accepted by Apple and seen on the devices", { ok: await yes("Is the third person gone from the group, for all three?"), saidBy: "the people" });
  tell("Please ask one of the two to add the third person again on their iPhone (5 minutes).");
  const back = await next("the change", event("conversation.members.changed", (d) => d.conversation.id === conversation && d.source === "change" && d.added.includes(third)), 5);
  step("10. people changed on an iPhone", { event: back.eventId, version: back.payload.data.details.version });

  await bridge.kill();
  await ask("The bridge is stopped. Ask one of them to name the group once more, and press Enter when they have.");
  bridge.start();
  await connected();
  const missed = await next("the second name", event("conversation.updated", (d) => d.conversation.id === conversation && d.conversation.name !== named.payload.data.conversation.name), 5);
  const known = await call("conversations.participants", { conversation });
  step("11. a change made while the bridge was stopped", { ok: known.items.length === 3, event: missed.eventId });
  step("12. every event above was read over AppPort", { events: seen.length });
}, { as: "organizer", others: [SECOND, THIRD] });
