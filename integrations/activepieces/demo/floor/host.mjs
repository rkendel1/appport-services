/**
 * The floor's AppPort host: one process that holds the connection to the devices and offers them over AppPort.
 *
 *   Activepieces ── AppPort, its own token ──► this host ── @appport/physical ── MQTT ──► Station 1
 *
 * It needs no other service of AppPort's: `@appport/core`, `@appport/server` and the physical provider, a broker, and a
 * directory. Nobody who calls it gets the broker's address or its credential.
 *
 *   FLOOR_DIR=./state FLOOR_BROKER=mqtt://127.0.0.1:1883 FLOOR_LOGIN=floor:secret node floor/host.mjs
 */
import { createHash, randomBytes, timingSafeEqual } from "node:crypto";
import { existsSync, mkdirSync, readFileSync, writeFileSync } from "node:fs";
import { join } from "node:path";
import { pathToFileURL } from "node:url";
import { permissionAuthorizer } from "@appport/authorization";
import { createApplication, defineEvent, instantiateProvider, MemoryExternalCallRecorder, MemoryIdempotencyStore } from "@appport/core";
import { publishPhysicalEvents, typedPhysical } from "@appport/physical/typed";
import { createServer } from "@appport/server";
import { serve } from "@appport/server/node";
import { clients, floor, select } from "./config.mjs";
import { deliver } from "./deliveries.mjs";
import { FileEventLog } from "./event-log.mjs";

const ID = "demo.fulfillment.floor";
const sha256 = (value) => createHash("sha256").update(value).digest();
const text = { type: "string" };

/** Who asked for what, and what came of it: the board's "authorization path". Of the caller's input it says nothing. */
const OPERATION = defineEvent({
  name: "floor.operation.recorded", version: 1, authorization: ["floor.audit"], description: "Someone used a capability of the floor, or was refused",
  payload: {
    type: "object", required: ["operation", "principal", "outcome", "requires", "requestId"],
    properties: { operation: text, principal: text, outcome: text, requires: { type: "array", items: text }, reason: text, requestId: text, traceId: text, durationMs: { type: "number" } },
  },
});

/** Each client's token is made on the first start and kept for the demo's own setup to read, in a file only its owner can. */
function tokens(dir) {
  const file = join(dir, "tokens.json");
  if (!existsSync(file)) writeFileSync(file, JSON.stringify(Object.fromEntries(Object.keys(clients).map((id) => [id, `floor_${randomBytes(24).toString("base64url")}`])), null, 2), { mode: 0o600 });
  const held = Object.entries(JSON.parse(readFileSync(file, "utf8"))).map(([id, token]) => [id, sha256(token)]);
  return (token) => held.find(([, hash]) => timingSafeEqual(hash, sha256(token)))?.[0];
}

export async function startFloor({ dir, broker, login, port = 0, log = () => {} }) {
  mkdirSync(dir, { recursive: true, mode: 0o700 });
  const whose = tokens(dir);
  const stopping = new AbortController();
  const config = floor(broker);
  const typed = typedPhysical(config, { select });
  const logger = { debug() {}, info: log, warn: log, error: log };
  const instance = await typed.provider.start({ name: "physical", config, credential: async () => login, log: logger, signal: stopping.signal });
  const recorder = new MemoryExternalCallRecorder();
  const eventLog = new FileEventLog(join(dir, "events.jsonl"));

  const permissions = permissionAuthorizer();
  const refusals = new Map();
  const application = createApplication({
    application: { id: ID, name: "Fulfillment Floor", version: "1.0.0", description: "One intake station with a gate, a light, a display and two lanes" },
    capabilities: instantiateProvider(typed.provider, instance, { name: "physical", recorder }),
    events: [...typed.events, OPERATION], eventLog, reconciliation: true, effects: { recorder }, idempotency: new MemoryIdempotencyStore(), logger,
    authorizer: {
      name: "floor",
      async authorize(request) {
        const decision = await permissions.authorize(request);
        if (!decision.allowed) refusals.set(request.requestId, decision.reason);
        return decision;
      },
    },
    telemetry: {
      record({ requestId, capability, version, principal, outcome, errorCode, traceId, durationMs }) {
        const reason = refusals.get(requestId) ?? errorCode;
        refusals.delete(requestId);
        if (capability.startsWith("appport.") || capability === "physical.events.read" || (principal === "board" && outcome === "succeeded")) return;
        const requires = application.manifest().capabilities.find((c) => c.name === capability)?.authorization ?? [];
        void application.emit({ name: OPERATION.name, payload: { operation: `${capability}@${version}`, principal: principal ?? "nobody", outcome, requires, requestId, traceId, durationMs, ...(reason === undefined ? {} : { reason }) } }).catch((error) => log(error.message));
      },
    },
  });

  const session = (id) => {
    const principal = { id, type: "service", ...(clients[id].agent ? { attributes: { agent: true } } : {}) };
    return { principal, session: { id: `session_${id}`, applicationId: ID, createdAt: new Date().toISOString(), principal, permissions: clients[id].permissions } };
  };
  const server = createServer({
    application,
    authenticate: ({ headers }) => {
      const id = whose(/^Bearer (\S+)$/.exec(headers?.authorization ?? "")?.[1] ?? "");
      return id ? session(id) : undefined;
    },
  });
  const running = await serve({ server, host: "127.0.0.1", port, websocket: false });

  const host = { id: "host", type: "service" };
  const own = { session: { id: "session_host", applicationId: ID, createdAt: new Date().toISOString(), principal: host, permissions: ["physical.consume"] } };
  let reads = 0;
  const loops = [
    publishPhysicalEvents({
      toEvent: typed.toEvent, emit: (event) => application.emit(event), signal: stopping.signal, onError: (error) => log(error.message),
      read: async (input) => {
        const response = await application.handleRequest({ protocol: "appport/1", type: "request", requestId: `host-${++reads}`, capability: { name: "physical.events.read", version: 1 }, input }, own);
        if (!response.ok) throw new Error(`${response.error.code}: ${response.error.message}`);
        return response.output;
      },
    }),
    deliver({ dir, eventLog, signal: stopping.signal, log }),
  ];
  return {
    url: running.url, port: running.port, application, eventLog,
    async close() { stopping.abort(); await running.close(); await instance.close?.(); await Promise.allSettled(loops); },
  };
}

if (import.meta.url === pathToFileURL(process.argv[1] ?? "").href) {
  const need = (name) => process.env[name] ?? (console.error(`${name} is not set`), process.exit(64));
  const host = await startFloor({ dir: need("FLOOR_DIR"), broker: need("FLOOR_BROKER"), login: need("FLOOR_LOGIN"), port: Number(process.env.PORT ?? 4700), log: (message) => console.log(`${new Date().toISOString()} ${message}`) });
  console.log(`the floor is at http://127.0.0.1:${host.port}`);
  for (const signal of ["SIGTERM", "SIGINT"]) process.once(signal, () => void host.close().then(() => process.exit(0)));
}
