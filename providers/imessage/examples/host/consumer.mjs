/**
 * An application of its own: it has a URL, a token and AppPort's client, and nothing of iMessage's.
 *
 *   node consumer.mjs <url> <token> <recipient> <text>
 *
 * It finds out what it can do, sends the text, waits for an answer from the same person, and prints what it saw.
 */
import { createClient } from "@appport/client";
import { createHttpTransport } from "@appport/transport-http";

const [url, token, recipient, text] = process.argv.slice(2);
const client = createClient({ transport: createHttpTransport({ url, headers: { authorization: `Bearer ${token}` } }) });
const manifest = await client.load();
const say = (what, value) => console.log(JSON.stringify({ [what]: value }));

// Whatever sends a message to people says so in the manifest.
const integration = manifest.attributes["appport.integration/1"].capabilities;
const send = manifest.capabilities.find((c) => integration[`${c.name}@${c.latestVersion}`]?.effects?.some((e) => e.type.endsWith(".message")));
const received = manifest.events.find((e) => /\.message\.received$/.test(e.name));
say("found", { send: { name: send.name, needs: send.authorization, input: send.inputSchema.required, failures: integration[`${send.name}@${send.latestVersion}`].failures.map((f) => f.code) }, received: { name: received.name, needs: received.authorization } });

const { items } = await client.call("imessage.accounts.list", {});
const account = items.find((a) => a.state === "connected").account;
let { cursor } = await client.call("appport.events.read", {});
for (let page; (page = await client.call("appport.events.read", { cursor })).events.length; ) cursor = page.cursor;
const sent = await client.call(send.name, { account, to: [recipient], text }, { idempotencyKey: `consumer-${process.pid}` });
say("sent", sent);

const deadline = Date.now() + 60_000;
while (Date.now() < deadline) {
  const page = await client.call("appport.events.read", { cursor });
  cursor = page.cursor;
  for (const event of page.events) {
    say("event", { name: event.event.name, id: event.eventId, data: event.payload.data });
    if (event.event.name === received.name && event.payload.data.conversation.id === sent.conversation.id) process.exit(0);
  }
  await new Promise((r) => setTimeout(r, 200));
}
console.error("no answer");
process.exit(1);
