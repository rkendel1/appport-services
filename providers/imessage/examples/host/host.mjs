/**
 * An AppPort host that offers iMessage accounts to applications and agents.
 *
 *   application ── AppPort over HTTP, its own token ──► this host ── @appport/imessage ── local socket ──► bridge ──► Apple
 *
 *   HOST_DIR=./state ACCOUNTS='{"support":{"socket":"/home/me/.imsg/appport/bridge.sock"}}' node host.mjs
 *
 * Who may do what is in CLIENTS. Each client's token is made on the first start, in HOST_DIR/tokens.json.
 */
import { createHash, randomBytes, timingSafeEqual } from "node:crypto";
import { existsSync, mkdirSync, readFileSync, writeFileSync } from "node:fs";
import { join } from "node:path";
import { permissionAuthorizer } from "@appport/authorization";
import { createApplication, instantiateProvider, MemoryExternalCallRecorder, MemoryIdempotencyStore } from "@appport/core";
import { imessage, imessageEvents, publishImessageEvents } from "@appport/imessage";
import { createServer } from "@appport/server";
import { serve } from "@appport/server/node";
import { FileEventLog } from "../../../../integrations/activepieces/demo/floor/event-log.mjs";

const ID = "example.imessage";
const CLIENTS = {
  // Writes messages. That does not let it see who else the account writes to, or change who is in a group.
  assistant: ["imessage.read", "imessage.recipients.resolve", "imessage.send", "imessage.receive"],
  organizer: ["imessage.read", "imessage.recipients.resolve", "imessage.send", "imessage.receive", "imessage.conversations.read", "imessage.participants.read", "imessage.groups.create", "imessage.groups.modify"],
  // Each thing that can be done to a message is allowed by itself. Whoever may answer may not take back by that.
  correspondent: ["imessage.read", "imessage.recipients.resolve", "imessage.send", "imessage.receive", "imessage.conversations.read", "imessage.messages.react", "imessage.messages.reply", "imessage.messages.edit", "imessage.messages.unsend"],
  // Seeing who has a message, seeing who read it, and seeing who types are three things, and saying so for the account two more.
  companion: ["imessage.read", "imessage.recipients.resolve", "imessage.send", "imessage.receive", "imessage.messages.delivery", "imessage.messages.read.receipts", "imessage.messages.read.mark", "imessage.presence.typing", "imessage.presence.typing.send"],
  archive: ["imessage.receive"],
};

const need = (name) => process.env[name] ?? (console.error(`${name} is not set`), process.exit(64));
const dir = need("HOST_DIR");
const accounts = JSON.parse(need("ACCOUNTS"));
const log = (level) => (message) => console.error(`${new Date().toISOString()} ${level} ${message}`);
const logger = { debug() {}, info: log("info"), warn: log("warn"), error: log("error") };
const sha256 = (value) => createHash("sha256").update(value).digest();

mkdirSync(dir, { recursive: true, mode: 0o700 });
const file = join(dir, "tokens.json");
if (!existsSync(file)) writeFileSync(file, JSON.stringify(Object.fromEntries(Object.keys(CLIENTS).map((id) => [id, randomBytes(24).toString("base64url")]))), { mode: 0o600 });
const tokens = Object.entries(JSON.parse(readFileSync(file, "utf8"))).map(([id, token]) => [id, sha256(token)]);
const session = (id, permissions) => {
  const principal = { id, type: "service" };
  return { principal, session: { id: `session_${id}`, applicationId: ID, createdAt: new Date().toISOString(), principal, permissions } };
};

const stopping = new AbortController();
const instance = await imessage.start({ name: "imessage", config: { accounts }, credential: async () => null, log: logger, signal: stopping.signal });
const recorder = new MemoryExternalCallRecorder();
const application = createApplication({
  application: { id: ID, name: "Messages", version: "1.0.0" },
  capabilities: instantiateProvider(imessage, instance, { name: "imessage", recorder }),
  events: [...imessageEvents], eventLog: new FileEventLog(join(dir, "events.jsonl")),
  authorizer: permissionAuthorizer(), effects: { recorder }, idempotency: new MemoryIdempotencyStore(), logger,
});

let reads = 0;
void publishImessageEvents({
  signal: stopping.signal, onError: (error) => logger.error(error.message), emit: (event) => application.emit(event),
  read: async (input) => {
    const response = await application.handleRequest({ protocol: "appport/1", type: "request", requestId: `host-${++reads}`, capability: { name: "imessage.events.read", version: 1 }, input }, session("host", ["imessage.consume"]));
    if (!response.ok) throw new Error(`${response.error.code}: ${response.error.message}`);
    return response.output;
  },
});

const server = createServer({
  application,
  authenticate: ({ headers }) => {
    const token = sha256(/^Bearer (\S+)$/.exec(headers?.authorization ?? "")?.[1] ?? "");
    const id = tokens.find(([, hash]) => timingSafeEqual(hash, token))?.[0];
    return id && session(id, CLIENTS[id]);
  },
});
const running = await serve({ server, host: "127.0.0.1", port: Number(process.env.PORT ?? 4710), websocket: false });
console.log(`http://127.0.0.1:${running.port}/appport`);
for (const signal of ["SIGTERM", "SIGINT"]) process.once(signal, async () => { stopping.abort(); await running.close(); await instance.close(); process.exit(0); });
