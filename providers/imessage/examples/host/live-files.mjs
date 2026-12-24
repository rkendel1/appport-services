/**
 * The same path as files.test.mjs, with a real Apple account and a person who answers. It sends real iMessages with a
 * picture and a document, so it asks before the first one, and it is never part of CI.
 *
 *   BRIDGE=/path/to/appport-imessage-bridge STATE=~/.imsg RECIPIENT=+15550100 node live-files.mjs
 *
 * STATE and RECIPIENT as for live.mjs, which should have succeeded before. `npm run build` at the root of the repository.
 *
 * Prints one line of JSON per step, without names, content or people: keep that as the evidence. Whether Apple's store
 * takes and gives what the bridge says is shown by steps 2 to 5; whether a phone can open it only its owner can say.
 */
import { createHash } from "node:crypto";
import { crc32, deflateSync } from "node:zlib";
import { live } from "./support.mjs";

/** A picture that any phone can show: 320 by 200, in one colour. */
function picture() {
  const chunk = (type, data) => {
    const body = Buffer.concat([Buffer.from(type), data]);
    const [size, sum] = [Buffer.alloc(4), Buffer.alloc(4)];
    size.writeUInt32BE(data.length);
    sum.writeUInt32BE(crc32(body));
    return Buffer.concat([size, body, sum]);
  };
  const header = Buffer.from([0, 0, 1, 64, 0, 0, 0, 200, 8, 2, 0, 0, 0]);
  const rows = Buffer.concat(Array.from({ length: 200 }, () => Buffer.concat([Buffer.from([0]), Buffer.alloc(320 * 3, Buffer.from([10, 132, 255]))])));
  return Buffer.concat([Buffer.from("89504e470d0a1a0a", "hex"), chunk("IHDR", header), chunk("IDAT", deflateSync(rows)), chunk("IEND", Buffer.alloc(0))]);
}
const text = Buffer.from("A test document from an AppPort application.\n".repeat(200_000));
const digest = (bytes) => `sha256:${createHash("sha256").update(bytes).digest("hex")}`;

await live("files-host.mjs", async ({ recipient, ask, tell, step, client, host, next, answer, seen }) => {
  const authorization = `Bearer ${host.token("assistant")}`;
  const upload = async (name, type, body) => (await fetch(`${host.filesUrl}?name=${name}`, { method: "POST", headers: { authorization, "content-type": type }, body })).json();
  const attachments = [{ file: await upload("appport-test.png", "image/png", picture()) }, { file: await upload("appport-test.txt", "text/plain", text) }];
  const at = Date.now();
  const sent = await client().call("imessage.messages.send", { account: "support", to: [recipient], text: "AppPort test: a blue picture and a text file of 9 MB.", attachments }, { idempotencyKey: `live-files-${at}`, timeoutMs: 120_000 });
  step("2. outbound attachments, uploaded and accepted", { message: sent.id, bytes: attachments.map((a) => a.file.size), seconds: Math.round((Date.now() - at) / 1000) });
  const delivered = await next("the delivery receipt", (e) => e.event.name === "imessage.message.delivered" && e.payload.data.message === sent.id, 3).catch(() => null);
  step("3. outbound attachments, message delivered to the device", { ok: delivered !== null, event: delivered?.eventId });
  const opened = await ask("Can the recipient see a blue picture, and open the text file? Type yes or no.");
  step("4. outbound attachments, opened on the device", { ok: opened === "yes", saidBy: "the recipient" });

  tell("Please ask the recipient to answer with a photo, and a video or voice message if they like, in one message (5 minutes).");
  const message = await next("the answer", (e) => answer([])(e) && e.payload.data.attachments.length > 0, 5);
  for (const { id } of message.payload.data.attachments) {
    const event = await next("its attachment", (e) => /^imessage\.attachment\./.test(e.event.name) && e.payload.data.id === id, 5);
    const { status, failure, file, sha256, mimeType, size, details } = event.payload.data;
    if (status !== "stored") { step("5. inbound attachment", { ok: false, status, failure }); continue; }
    const bytes = Buffer.from(await (await fetch(file.url, { headers: { authorization } })).arrayBuffer());
    step("5. inbound attachment, stored, and read by its reference", { ok: digest(bytes) === file.digest && file.digest === `sha256:${sha256}`, event: event.eventId, mimeType, storedAs: file.contentType, bytes: size, details });
  }
  step("6. every event above was read over AppPort", { events: seen.length });
});
