/**
 * An application of its own that shows what became of its messages, person by person, and who is typing. It has a URL, a
 * token and AppPort's client, and nothing of iMessage's.
 *
 *   node presence-consumer.mjs <url> <token>
 *
 * It finds out what this host offers, writes into the conversation of the last message that came, and follows what is
 * known of it until someone answers. The answer it marks as read, because its user has: nothing else does that. What the
 * host does not offer it leaves out, and says so, rather than showing something that it does not know. Prints a line of
 * JSON for each step.
 */
import { createClient } from "@appport/client";
import { createHttpTransport } from "@appport/transport-http";

const [url, token] = process.argv.slice(2);
const client = createClient({ transport: createHttpTransport({ url, headers: { authorization: `Bearer ${token}` } }) });
const say = (what, value) => console.log(JSON.stringify({ [what]: value }));
const key = (what) => ({ idempotencyKey: `presence-${process.pid}-${what}` });
const sleep = (ms) => new Promise((done) => setTimeout(done, ms));

// 1. What there is: in the manifest if AppPort's provider has it, and per account whether it works now.
const manifest = await client.load();
const find = (words) => manifest.capabilities.find((c) => c.name.endsWith(`.${words}`));
const USES = { delivery: "messages.delivery", "read.receipts": "messages.read.receipts", "read.mark": "messages.read.mark", typing: "presence.typing", "typing.send": "presence.typing.start" };
const { items } = await client.call(find("accounts.list").name, {});
const { account, interactions = {} } = items.find((a) => a.state === "connected");
const can = Object.fromEntries(Object.entries(USES).map(([what, name]) => [what, find(name) ? interactions[what] ?? "unavailable" : "unsupported"]));
say("can", can);
say("needs", Object.fromEntries(Object.entries(USES).flatMap(([what, name]) => (find(name) ? [[what, find(name).authorization]] : []))));
/** What is there, or that it is left out; what fails is told by its code, and nothing else depends on it. */
async function optional(what, name, input, ...more) {
  if (can[what] !== "available") return { leftOut: can[what] };
  return client.call(find(name).name, { account, ...input }, ...more).catch((e) => ({ refused: e.code }));
}

// 2. Where it writes: the conversation of the last message that came.
const seen = new Set();
let cursor;
async function read(from) {
  const page = await client.call("appport.events.read", cursor ? { cursor } : { from });
  cursor = page.cursor;
  return page.events.filter((e) => !seen.has(e.eventId) && seen.add(e.eventId));
}
const past = [];
for (let more; (more = await read("earliest")).length; ) past.push(...more);
const asked = past.findLast((e) => e.event.name.endsWith(".message.received")).payload.data;
const conversation = asked.conversation.id;
say("conversation", { id: conversation, last: asked.id });

// 3. Its user types, and sends. Whoever starts to type has to stop.
const typing = (how) => optional("typing.send", `presence.typing.${how}`, { conversation }, key(how));
const started = await typing("start");
const sent = await client.call(find("messages.send").name, { account, conversation, text: "At eight?" }, key("send"));
const stopped = await typing("stop");
say("typed", [started, stopped].map((t) => t.status ?? t));
say("sent", { id: sent.id, status: sent.status });

// 4. What is known of it, each time it is asked. Nothing is made up for whom nothing was heard of.
const people = (found, more = () => ({})) => (found.participants ? found.participants.map((p) => ({ who: p.participant, state: p.state, ...more(p) })) : found);
async function known() {
  const delivery = await optional("delivery", "messages.delivery", { message: sent.id });
  const readers = await optional("read.receipts", "messages.read.receipts", { message: sent.id });
  return { ...(delivery.sending ? { taken: delivery.sending.status } : {}), arrived: people(delivery), read: people(readers, (p) => (p.at ? { at: p.at } : {})) };
}
say("atFirst", await known());
say("waiting", { id: sent.id });

// 5. Who types is asked for beside everything else: it is over soon, and nothing waits for it.
let over = false;
const watching = (async () => {
  if (can.typing !== "available") return say("watching", { leftOut: can.typing });
  let from;
  while (!over) {
    const page = await client.call(find("presence.typing").name, { account, ...(from ? { cursor: from, waitMs: 2_000 } : {}) }).catch((e) => ({ refused: e.code }));
    if (page.refused) { say("watching", page); await sleep(500); continue; }
    if (!from) say("watching", { observing: page.observing });
    from = page.cursor;
    for (const { type, data } of page.events) say("typing", { type, who: data.participant, where: data.conversation.id, ...(data.reason ? { reason: data.reason } : {}), now: page.typing.map((t) => t.participant) });
  }
})();

// 6. Until someone answers. The receipts come as events too, each of one person.
let answer;
for (const deadline = Date.now() + 60_000; !answer && Date.now() < deadline; await sleep(100)) {
  for (const { event, payload: { data } } of await read()) {
    if (/\.message\.(delivered|read)$/.test(event.name)) say("receipt", { name: event.name, message: data.message, by: data.by, own: data.own, where: data.conversation?.id });
    if (event.name.endsWith(".message.received") && data.conversation.id === conversation) answer = data;
  }
}
if (!answer) { console.error("nobody answered"); process.exit(1); }
over = true;
await watching;
say("answer", { id: answer.id, from: answer.sender });
say("atLast", await known());

// 7. Its user has read the answer. Only now does anyone hear of it, and it is known here.
const own = async () => { const r = await optional("read.receipts", "messages.read.receipts", { message: answer.id }); return r.own ?? r; };
const before = await own();
const marked = await optional("read.mark", "messages.read.mark", { conversation, message: answer.id }, key("read"));
say("marked", { before: before.state ?? before, done: marked.status ?? marked, after: (await own()).state ?? before });
// 8. And it goes on as ever.
const last = await client.call(find("messages.send").name, { account, conversation, text: "See you then." }, key("last"));
say("last", { id: last.id, status: last.status });
