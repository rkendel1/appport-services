/**
 * An application of its own, for files: it has two URLs of a host, a token and AppPort's client, and nothing of
 * iMessage's.
 *
 *   node files-consumer.mjs <AppPort url> <files url> <token> <recipient> <file> <content type>
 *
 * It finds out that messages can carry files, sends one, waits for one from the same person, fetches it, checks it,
 * and prints what it saw.
 */
import { createHash } from "node:crypto";
import { readFileSync } from "node:fs";
import { basename } from "node:path";
import { createClient } from "@appport/client";
import { createHttpTransport } from "@appport/transport-http";

const [url, filesUrl, token, recipient, path, contentType] = process.argv.slice(2);
const authorization = `Bearer ${token}`;
const client = createClient({ transport: createHttpTransport({ url, headers: { authorization } }) });
const say = (what, value) => console.log(JSON.stringify({ [what]: value }));
const sha256 = (bytes) => `sha256:${createHash("sha256").update(bytes).digest("hex")}`;

// 1. Whatever sends a message to people, and takes files with it, says so in the manifest. So does what tells of one.
const manifest = await client.load();
const integration = manifest.attributes["appport.integration/1"].capabilities;
const send = manifest.capabilities.find((c) => integration[`${c.name}@${c.latestVersion}`]?.effects?.some((e) => e.type.endsWith(".message")) && c.inputSchema.properties.attachments?.items.properties.file.title === "BlobRef");
const arrived = manifest.events.find((e) => /\.attachment\.received$/.test(e.name));
const describe = manifest.capabilities.find((c) => /\.attachments\.get$/.test(c.name));
// 2. And what it takes to be allowed to.
say("found", { send: { name: send.name, needs: send.authorization }, arrived: { name: arrived.name, needs: arrived.authorization }, describe: { name: describe.name, needs: describe.authorization } });

const { items } = await client.call("imessage.accounts.list", {});
const account = items.find((a) => a.state === "connected").account;
let { cursor } = await client.call("appport.events.read", {});
for (let page; (page = await client.call("appport.events.read", { cursor })).events.length; ) cursor = page.cursor;

// 3. The file goes to the application, which answers with a reference, and the reference goes into the message.
const uploaded = await fetch(`${filesUrl}?name=${encodeURIComponent(basename(path))}`, { method: "POST", headers: { authorization, "content-type": contentType }, body: readFileSync(path) });
const file = await uploaded.json();
const sent = await client.call(send.name, { account, to: [recipient], text: "Is this the one?", attachments: [{ file }] }, { idempotencyKey: `consumer-${process.pid}`, timeoutMs: 120_000 });
say("sent", { ...sent, file });

for (const deadline = Date.now() + 60_000; Date.now() < deadline; await new Promise((r) => setTimeout(r, 200))) {
  const page = await client.call("appport.events.read", { cursor });
  cursor = page.cursor;
  for (const { event, eventId, payload } of page.events) {
    // 4. and 8. The message, and then its attachment, as events.
    say("event", { name: event.name, id: eventId, data: payload.data });
    if (event.name !== arrived.name) continue;
    // 5. The content, by its reference. 6. What is known of it.
    const answer = await fetch(payload.data.file.url, { headers: { authorization } });
    const bytes = Buffer.from(await answer.arrayBuffer());
    if (sha256(bytes) !== payload.data.file.digest) throw new Error("not the content that the event describes");
    say("fetched", { bytes: bytes.length, digest: payload.data.file.digest, contentType: answer.headers.get("content-type"), disposition: answer.headers.get("content-disposition") });
    say("described", await client.call(describe.name, { account, id: payload.data.id }));
    process.exit(0);
  }
}
console.error("no file came back");
process.exit(1);
