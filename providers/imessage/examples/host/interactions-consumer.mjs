/**
 * An application of its own that keeps a conversation as people see it: with its reactions, answers and edits, and
 * without what was taken back. It has a URL, a token and AppPort's client, and nothing of iMessage's.
 *
 *   node interactions-consumer.mjs <url> <token>
 *
 * It finds out what can be done here, reads a conversation, reacts to the last message in it, answers it, edits, takes
 * something back, and goes on writing. What this host does not offer it leaves out. It ends when someone answers its last
 * message, and prints a line of JSON for each step, and the conversation as it is then.
 */
import { createClient } from "@appport/client";
import { createHttpTransport } from "@appport/transport-http";

const [url, token] = process.argv.slice(2);
const client = createClient({ transport: createHttpTransport({ url, headers: { authorization: `Bearer ${token}` } }) });
const say = (what, value) => console.log(JSON.stringify({ [what]: value }));
const key = (what) => ({ idempotencyKey: `consumer-${process.pid}-${what}` });

// 1. What there is to do to a message: in the manifest if AppPort's provider has it, and per account whether it works now.
const manifest = await client.load();
const find = (words) => manifest.capabilities.find((c) => c.name.endsWith(words));
const contracts = manifest.attributes["appport.integration/1"].capabilities;
const [accounts, list, send] = ["accounts.list", "conversations.list", "messages.send"].map(find);
const { items } = await client.call(accounts.name, {});
const { account, interactions = {} } = items.find((a) => a.state === "connected");
const can = Object.fromEntries(["react", "reply", "edit", "unsend", "delete"].map((what) => [what, find(`messages.${what}`) ? interactions[what] ?? "available" : "unsupported"]));
say("can", can);
say("needs", Object.fromEntries(Object.keys(can).flatMap((what) => { const c = find(`messages.${what}`); return c ? [[what, [c.authorization, contracts[`${c.name}@${c.latestVersion}`].effects.map((e) => e.type)]]] : []; })));

/** The conversation, from events alone. They may come twice, and what is done to a message before the message itself. */
const messages = new Map();
const seen = new Set();
const message = (id) => messages.get(id) ?? messages.set(id, { reactions: new Set(), edited: "" }).get(id);
function apply({ event, eventId, payload: { at, data } }) {
  if (seen.has(eventId)) return false;
  seen.add(eventId);
  const what = /\.message\.(received|sent|reaction|edited|unsent)$/.exec(event.name)?.[1];
  if (what === "received" || what === "sent") {
    const m = message(data.id);
    Object.assign(m, { at: data.at, from: data.sender, conversation: data.conversation.id, replyTo: data.replyTo, ...(m.edited || m.unsent ? {} : { text: data.text }), ...(data.unsentAt ? { unsent: true, text: undefined } : {}) });
  } else if (what === "reaction") {
    const reaction = `${data.emoji ?? data.reaction} ${data.sender}`;
    message(data.message).reactions[data.added ? "add" : "delete"](reaction);
  } else if (what === "edited") {
    const m = message(data.message);
    if (at >= m.edited && !m.unsent) Object.assign(m, { edited: at, text: data.text ?? "(changed)" });
  } else if (what === "unsent") Object.assign(message(data.message), { unsent: true, text: undefined });
  return what;
}
let cursor;
async function read(from) {
  const page = await client.call("appport.events.read", cursor ? { cursor } : { from });
  cursor = page.cursor;
  return page.events.filter(apply);
}
while ((await read("earliest")).length);

// 2. A conversation, and what was said in it.
const conversation = (await client.call(list.name, { account, kind: "direct" })).items[0].id;
const thread = () => [...messages].filter(([, m]) => m.conversation === conversation).sort(([, a], [, b]) => a.at.localeCompare(b.at));
const view = () => thread().map(([id, m]) => ({ id, from: m.from, ...(m.unsent ? { unsent: true } : { text: m.text }), ...(m.edited && !m.unsent ? { edited: true } : {}), ...(m.replyTo ? { replyTo: m.replyTo } : {}), reactions: [...m.reactions].sort() }));
say("conversation", { id: conversation, messages: view() });
const [last] = thread().at(-1);

/** What was sent from here comes back in no event, so it is written down when it was accepted. */
const wrote = (sent, text, replyTo) => { Object.assign(message(sent.id), { at: sent.at, from: "me", conversation, text, replyTo }); return sent; };
const write = async (what, text) => wrote(await client.call(send.name, { account, conversation, text }, key(what)), text);
async function doing(name, what, input) {
  if (can[what] !== "available") return say(name, { leftOut: can[what] });
  const done = await client.call(find(`messages.${what}`).name, { account, conversation, ...input }, key(name)).catch((e) => e);
  // Its own answer counts for more than what was said before it.
  if (done instanceof Error) return say(name, { refused: done.code });
  say(name, { id: done.id, message: done.message, status: done.status });
  return done;
}

// 3., 4. A reaction, and gone again; and one that no iPhone has is refused, not replaced.
await doing("reacted", "react", { message: last, reaction: "love" });
await doing("unreacted", "react", { message: last, reaction: "love", remove: true });
await doing("kept", "react", { message: last, reaction: "emoji", emoji: "🎉" });
await doing("invented", "react", { message: last, reaction: "hug" });
// 5. An answer to that message.
const answer = await doing("replied", "reply", { message: last, text: "Yes, at eight." });
if (answer) wrote(answer, "Yes, at eight.", last);
// 6. A message of its own says something else. Someone else's cannot.
const mine = await write("message", "I bring a cake.");
if (await doing("edited", "edit", { message: mine.id, text: "I bring two cakes." })) Object.assign(message(mine.id), { edited: mine.at, text: "I bring two cakes." });
await doing("notMine", "edit", { message: last, text: "Never mind." });
// 7., 8. One is taken back. That is not to delete it, which is not offered as if it were.
const slip = await write("slip", "Wrong chat");
if (await doing("unsent", "unsend", { message: slip.id })) Object.assign(message(slip.id), { unsent: true, text: undefined });
await doing("unsentAgain", "react", { message: slip.id, reaction: "like" });
await doing("deleted", "delete", { message: slip.id });

// 9., 10. Goes on as always, and follows what others do, until one of them answers.
const wait = await write("last", "Anything else?");
say("waiting", { id: wait.id });
for (const deadline = Date.now() + 60_000; Date.now() < deadline; await new Promise((r) => setTimeout(r, 100))) {
  let over = false;
  for (const { event, payload } of await read()) {
    if (/\.message\.(reaction|edited|unsent)$/.test(event.name)) say("event", { name: event.name, at: payload.at, data: payload.data });
    over ||= payload.data.replyTo === wait.id;
  }
  if (over) { say("thread", view()); process.exit(0); }
}
console.error("nobody answered");
process.exit(1);
