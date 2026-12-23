/**
 * What the plant's operator registers: the devices, how each is reached, whose they are, and which applications may use
 * them. This is the only place that knows a protocol. `mqtt` and `http` describe the same pumps; no application changes
 * between them.
 */
const none = { type: "object", properties: {}, additionalProperties: false };
const rpm = { type: "object", properties: { rpm: { type: "integer", minimum: 0, maximum: 3000 } }, required: ["rpm"], additionalProperties: false };
const alarm = { type: "object", properties: { alarmId: { type: "string" }, code: { type: "string" }, ts: { type: "string" } }, required: ["code"] };
const setSpeed = { description: "Set the pump's speed", effect: "actuation", input: rpm, output: rpm, timeoutSeconds: 3 };
const readSpeed = { description: "Measure the speed now", effect: "read", input: none, output: rpm, timeoutSeconds: 3 };

const pump = (id, name, tenant, location, staleAfterSeconds) => ({
  id, name, tenant, location, type: "equipment.pump", staleAfterSeconds, reportEverySeconds: 1,
  properties: { rpm: { schema: { type: "number", minimum: 0 }, unit: "rpm" }, bearingC: { schema: { type: "number" }, unit: "°C", path: "bearing.c" } },
});
const roomOf = (id, name, tenant) => ({ id, name, tenant, type: "space.room" });

const things = (staleAfterSeconds) => ({
  rooms: [roomOf("plant-room", "Plant room", "acme"), roomOf("cellar", "Cellar", "globex")],
  pumps: [
    pump("pump-1", "Feed pump", "acme", "plant-room", staleAfterSeconds),
    pump("pump-2", "Fire pump", "acme", "plant-room", staleAfterSeconds),
    pump("pump-9", "Bilge pump", "globex", "cellar", staleAfterSeconds),
  ],
});

const mqtt = (url, { rooms, pumps }) => ({
  connections: { plant: { protocol: "mqtt", url, credential: "connection-1", clientId: "plant-host" } },
  resources: [...rooms, ...pumps.map((p) => ({
    ...p, connection: "plant", state: `plant/${p.id}/telemetry`, timePath: "ts", replies: `plant/${p.id}/replies`,
    availability: { source: `plant/${p.id}/status`, online: "online", offline: "offline" },
    events: { "alarm.raised": { source: `plant/${p.id}/alarms`, data: alarm, idPath: "alarmId", atPath: "ts" } },
    capabilities: { setSpeed: { ...setSpeed, target: `plant/${p.id}/commands` }, readSpeed: { ...readSpeed, target: `plant/${p.id}/commands` } },
  }))],
});

const http = (url, { rooms, pumps }) => ({
  connections: { gateway: { protocol: "http", url, credential: "connection-1", pollSeconds: 1, submitters: ["gateway:plant"] } },
  resources: [...rooms, ...pumps.map((p) => ({
    ...p, connection: "gateway", state: `/${p.id}`, timePath: "ts",
    events: { "alarm.raised": { data: alarm, atPath: "ts" } },
    capabilities: { setSpeed: { ...setSpeed, target: `/${p.id}/commands` }, readSpeed: { ...readSpeed, target: `/${p.id}/commands` } },
  }))],
});

export const plant = (url, { staleAfterSeconds = 30 } = {}) => (url.startsWith("http") ? http : mqtt)(url, things(staleAfterSeconds));

/**
 * The applications the plant serves, and what its manager lets each do. Everything here becomes a grant in AuthBoundry,
 * where it can be revoked; an application not granted something is refused there, whatever it sends.
 *
 * `actuate` is per device and per operation. Nobody is granted the fire pump: Acme's application can see it, and no
 * one can move it through this host.
 */
const LOOK = ["physical.resources.list", "physical.resources.get", "physical.resources.state", "physical.resources.resolve", "physical.query", "physical.events.read"];
export const clients = {
  "app:acme-facility": { tenant: "acme", may: LOOK, actuate: ["pump-1/setSpeed"] },
  "app:acme-rounds": { tenant: "acme", may: ["physical.resources.state"], actuate: ["pump-1/setSpeed"] },
  "app:globex-facility": { tenant: "globex", may: LOOK, actuate: ["pump-9/setSpeed"] },
  "gateway:plant": { tenant: "acme", may: ["physical.events.submit"], actuate: [] },
};
