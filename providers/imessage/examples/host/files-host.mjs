/**
 * An AppPort host that offers an iMessage account with attachments. The accounts, the files and the records of every
 * call are AppPort Services'; what is told of them to applications is AppPort's own HTTP.
 *
 *   application ── AppPort, its own token ──► this host ── AppPort Services ── @appport/imessage ──► bridge ──► Apple
 *               └─ /files, the same token ──►            └─ its files (FileService)
 *
 *   HOST_DIR=./state ACCOUNTS='{"support":{"socket":"/home/me/.imsg/appport/bridge.sock"}}' node files-host.mjs
 *
 * Who may do what is in CLIENTS, for this example. It is asked for each call, as AuthBoundry would be.
 */
import { createHash, randomBytes, randomUUID, timingSafeEqual } from "node:crypto";
import { existsSync, mkdirSync, readFileSync, writeFileSync } from "node:fs";
import { join } from "node:path";
import { permissionAuthorizer } from "@appport/authorization";
import { createApplication, defineCapability, MemoryIdempotencyStore } from "@appport/core";
import { imessageAttachmentEvents, imessageEvents, imessageProvider, publishImessageEvents } from "@appport/imessage";
import { AppPortError } from "@appport/protocol";
import { createServer } from "@appport/server";
import { serve } from "@appport/server/node";
import { createServices, providerFiles } from "@appport/services";
import { FileEventLog } from "../../../../integrations/activepieces/demo/floor/event-log.mjs";

const [ID, TENANT, SELF] = ["example.imessage-files", "example", "service:messages"];
/** `files`: whose files they may read. What arrives for an account belongs to `imessage:<account>`. */
const CLIENTS = {
  assistant: { may: ["imessage.read", "imessage.recipients.resolve", "imessage.send", "imessage.receive"], files: ["assistant", "imessage:support"] },
  archive: { may: ["imessage.receive"], files: ["archive", "imessage:support"] },
  colleague: { may: ["imessage.send"], files: ["colleague"] },
};

const need = (name) => process.env[name] ?? (console.error(`${name} is not set`), process.exit(64));
const dir = need("HOST_DIR");
const port = Number(process.env.PORT ?? 4711);
const accounts = Object.fromEntries(Object.entries(JSON.parse(need("ACCOUNTS"))).map(([name, account]) => [name, { ...account, tenant: TENANT }]));
const log = (level) => (message) => console.error(`${new Date().toISOString()} ${level} ${message}`);
const logger = { debug() {}, info: log("info"), warn: log("warn"), error: log("error") };
const sha256 = (value) => createHash("sha256").update(value).digest();

mkdirSync(dir, { recursive: true, mode: 0o700 });
const file = join(dir, "tokens.json");
if (!existsSync(file)) writeFileSync(file, JSON.stringify(Object.fromEntries(Object.keys(CLIENTS).map((id) => [id, randomBytes(24).toString("base64url")]))), { mode: 0o600 });
const tokens = Object.entries(JSON.parse(readFileSync(file, "utf8"))).map(([id, token]) => [id, sha256(token)]);
const clientOf = (headers) => {
  const token = sha256(/^Bearer (\S+)$/.exec(headers?.authorization ?? "")?.[1] ?? "");
  return tokens.find(([, hash]) => timingSafeEqual(hash, token))?.[0];
};

const definition = imessageProvider({
  storage: providerFiles(() => services, { keepDays: Number(process.env.KEEP_DAYS ?? 30), url: (id) => `http://127.0.0.1:${port}/files/${id}` }),
  ...(process.env.RETRY_MS ? { retryMs: JSON.parse(process.env.RETRY_MS) } : {}),
});
const asks = Object.fromEntries(definition.capabilities.map((c) => [c.options.name, c.options.authorization]));
const allows = (who, capability, { owner = "", operation } = {}) => {
  if (who === SELF) return ["integrations.providers.start", "imessage.events.read"].includes(capability) || (/^files\.(read|write)$/.test(capability) && owner.startsWith("imessage:")) || (capability === "files.delete" && operation === "lifecycle");
  const client = CLIENTS[who];
  if (capability === "files.read") return client?.files.includes(owner);
  if (capability === "files.write") return client !== undefined && owner === who;
  return asks[capability]?.every((permission) => client?.may.includes(permission)) ?? false;
};
const authorizer = {
  authorize: async (request) => ({
    decision_id: randomUUID(), allowed: allows(request.subject.id, request.capability, request.resource.attributes) === true,
    capability: request.capability, tenant_id: request.tenant_id, application_id: request.application_id, subject: request.subject, resource: request.resource,
  }),
};
const services = createServices({
  path: join(dir, "services"), application: ID, authorizer, servicePrincipal: { principalId: SELF },
  integrations: { log: logger, providers: [{ definition, tenantId: TENANT, config: { accounts, attachments: { maxBytes: 100 * 1024 * 1024 } } }] },
});
await services.integrations.startProviders();
const self = () => services.gateway.servicePrincipal(TENANT);
const as = (id) => services.identify({ principalId: id, principalType: "host_session", tenantId: TENANT });

/** What Services refuses, in AppPort's words. */
const CODES = { DENIED: "FORBIDDEN", INVALID_REQUEST: "INVALID_INPUT", NOT_FOUND: "NOT_FOUND", CONFLICT: "CONFLICT" };
const said = (error) => {
  const { reason } = error.details ?? {};
  const unknown = reason === "effect_outcome_unknown" || reason === "idempotency_outcome_unknown";
  return new AppPortError(/^imessage\./.test(reason) ? reason : CODES[error.code] ?? "INTERNAL_ERROR", error.message, { details: { ...error.failureDetails, ...(reason ? { reason: unknown ? reason.toUpperCase() : reason } : {}), ...(error.callId ? { callId: error.callId } : {}) } });
};
/** The provider's capabilities as this application's own: the same contract, carried out by Services for the same caller. */
const capabilities = definition.capabilities.filter((c) => c.options.name !== "imessage.events.read").map(({ options: { handler, verify, authority, idempotency, ...declared } }) => defineCapability({
  ...declared,
  ...(idempotency ? { idempotency: "supported" } : {}), ...(authority ? { integration: { ...declared.integration, authority } } : {}),
  handler: (input, { session, idempotencyKey }) => services.invoke(declared.name, { input, ...(idempotencyKey ? { idempotencyKey } : {}) }, { principal: as(session.principal.id) }).catch((error) => { throw said(error); }),
}));
const application = createApplication({
  application: { id: ID, name: "Messages", version: "1.0.0" }, capabilities,
  events: [...imessageEvents, ...imessageAttachmentEvents], eventLog: new FileEventLog(join(dir, "events.jsonl")),
  authorizer: permissionAuthorizer(), idempotency: new MemoryIdempotencyStore(), logger,
});

const stopping = new AbortController();
void publishImessageEvents({
  tenant: TENANT, signal: stopping.signal, onError: (error) => logger.error(error.message), emit: (event) => application.emit(event),
  read: (input) => services.invoke("imessage.events.read", { input }, { principal: self() }),
});
const sweeping = setInterval(() => void services.files.sweep(TENANT, self()).catch((error) => logger.error(error.message)), 3_600_000).unref();

/** Bytes are the application's to carry: AppPort carries the reference. `POST /files?name=` and `GET /files/<id>`. */
async function files(request, response) {
  const answer = (status, value) => response.writeHead(status, { "content-type": "application/json" }).end(JSON.stringify(value));
  const { pathname, searchParams } = new URL(request.url, "http://host");
  const client = clientOf(request.headers);
  if (!client) return answer(401, { error: "unauthorized" });
  try {
    if (request.method === "POST" && pathname === "/files") {
      const chunks = [];
      let size = 0;
      for await (const chunk of request) if ((size += chunk.length) > 64 * 1024 * 1024) return answer(413, { error: "too large" }); else chunks.push(chunk);
      const contentType = request.headers["content-type"] ?? "application/octet-stream";
      const kept = await services.files.upload({ name: searchParams.get("name") ?? "file", contentType, data: Buffer.concat(chunks) }, as(client));
      return answer(201, { type: "blob", id: kept.id, size: kept.size, contentType, digest: kept.checksum });
    }
    const id = /^\/files\/([\w-]+)$/.exec(pathname)?.[1];
    if (request.method !== "GET" || !id) return answer(404, { error: "not found" });
    const { file: found, bytes } = await services.files.download(TENANT, id, as(client));
    // It may come from a stranger: to be saved, not to be shown as a page of this host.
    response.writeHead(200, { "content-type": found.contentType ?? "application/octet-stream", "content-length": bytes.length, "content-disposition": `attachment; filename*=UTF-8''${encodeURIComponent(found.name).replace(/'/g, "%27")}`, "x-content-type-options": "nosniff", "cache-control": "private, no-store" }).end(bytes);
  } catch (error) {
    // Whoever may not read a file is not told that it is there.
    if (error.code !== "DENIED" && error.name !== "FileNotFoundError") logger.error(error.message);
    answer(error.code === "DENIED" || error.name === "FileNotFoundError" ? 404 : 500, { error: "no such file" });
  }
}

const server = createServer({
  application,
  authenticate: ({ headers }) => {
    const id = clientOf(headers);
    const principal = { id, type: "service" };
    return id && { principal, session: { id: `session_${id}`, applicationId: ID, createdAt: new Date().toISOString(), principal, permissions: CLIENTS[id].may } };
  },
});
const running = await serve({ server, host: "127.0.0.1", port, websocket: false, fallback: (request, response) => void files(request, response) });
console.log(`http://127.0.0.1:${running.port}/appport`);
for (const signal of ["SIGTERM", "SIGINT"]) process.once(signal, async () => { clearInterval(sweeping); stopping.abort(); await running.close(); await services.integrations.close(); process.exit(0); });
