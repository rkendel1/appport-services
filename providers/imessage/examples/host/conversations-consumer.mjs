/**
 * An application of its own that works with conversations and groups: it has a URL, a token and AppPort's client, and
 * nothing of iMessage's.
 *
 *   node conversations-consumer.mjs <url> <token> <person> <newcomer>
 *
 * `person` and `newcomer` are phone numbers or email addresses. It finds out what it can do, reads what is there, writes
 * to `person`, adds `newcomer` to a group and removes them again, begins a group of its own, and waits until someone else
 * has changed one. It prints a line of JSON for each.
 */
import { createClient } from "@appport/client";
import { createHttpTransport } from "@appport/transport-http";

const [url, token, person, newcomer] = process.argv.slice(2);
const client = createClient({ transport: createHttpTransport({ url, headers: { authorization: `Bearer ${token}` } }) });
const say = (what, value) => console.log(JSON.stringify({ [what]: value }));
const key = (what) => ({ idempotencyKey: `consumer-${process.pid}-${what}` });

// 1. What there is, what each needs, and what it does to people.
const manifest = await client.load();
const contracts = manifest.attributes["appport.integration/1"].capabilities;
const find = (words) => manifest.capabilities.find((c) => c.name.endsWith(words));
const [list, get, participants, resolve, send, create, add, remove] = ["conversations.list", "conversations.get", "conversations.participants", "recipients.resolve", "messages.send", "groups.create", "participants.add", "participants.remove"].map(find);
say("capabilities", [list, get, participants, resolve, send, create, add, remove].map((c) => ({ name: c.name, needs: c.authorization, effects: contracts[`${c.name}@${c.latestVersion}`]?.effects?.map((e) => e.type) ?? [] })));
say("events", manifest.events.map((e) => e.name).filter((name) => /conversation|participant/.test(name)));

const { items } = await client.call(find("accounts.list").name, {});
const { account } = items.find((a) => a.state === "connected");
let { cursor } = await client.call("appport.events.read", {});
for (let page; (page = await client.call("appport.events.read", { cursor })).events.length; ) cursor = page.cursor;

// 2.–4. The conversations, one of them, and who is in it.
const seen = await client.call(list.name, { account });
say("conversations", { coverage: seen.coverage, since: seen.since, items: seen.items.map((c) => ({ id: c.id, kind: c.kind, name: c.name })) });
const direct = seen.items.find((c) => c.kind === "direct");
say("details", await client.call(get.name, { account, conversation: direct.id }));
say("participants", (await client.call(participants.name, { account, conversation: direct.id })).items);

// 5., 6. Can this person be reached, and if so a message to them.
const { items: [found] } = await client.call(resolve.name, { account, recipients: [person] });
say("resolved", found);
if (!found.reachable) process.exit(1);
const sent = await client.call(send.name, { account, to: [found.handle], text: "Are you coming tonight?" }, key("message"));
say("sent", { id: sent.id, status: sent.status, conversation: sent.conversation.id });

// 7., 8. A group, and who is in it.
const group = (await client.call(list.name, { account, kind: "group" })).items[0];
const members = async () => (await client.call(participants.name, { account, conversation: group.id })).items.map((p) => p.handle);
say("group", { ...group, members: await members() });

// 9. A message to all of it, one more in it, and one fewer; then one of its own.
await client.call(send.name, { account, conversation: group.id, text: "Someone is joining us." }, key("group-message"));
const added = await client.call(add.name, { account, conversation: group.id, participants: [newcomer] }, key("add"));
say("added", { status: added.status, added: added.added, members: await members() });
const refused = await client.call(add.name, { account, conversation: group.id, participants: [newcomer] }, key("add-again")).catch((e) => e);
say("refused", { code: refused.code });
const removed = await client.call(remove.name, { account, conversation: group.id, participants: [newcomer] }, key("remove"));
say("removed", { status: removed.status, removed: removed.removed, members: await members() });
const created = await client.call(create.name, { account, participants: [person, newcomer], name: "Just us", text: "A smaller group." }, key("create"));
say("created", { status: created.status, conversation: created.conversation });

// 10. All of that as events, and what others do.
for (const deadline = Date.now() + 60_000; Date.now() < deadline; await new Promise((r) => setTimeout(r, 100))) {
  const page = await client.call("appport.events.read", { cursor });
  cursor = page.cursor;
  for (const { event, eventId, payload } of page.events) {
    if (!/conversation|participant/.test(event.name)) continue;
    say("event", { name: event.name, id: eventId, at: payload.at, account: payload.account, data: payload.data });
    if (/conversation\.updated$/.test(event.name) && payload.data.source === "change") process.exit(0);
  }
}
console.error("nobody changed a group");
process.exit(1);
