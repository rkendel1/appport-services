/**
 * What the operator registers. This file is the only place that knows how a resource is reached: `mqtt` and `http` below
 * describe the same pump, and nothing in feltkit/ or src/ changes between them.
 */
const none = { type: "object", properties: {}, additionalProperties: false };
const rpm = { type: "object", properties: { rpm: { type: "integer", minimum: 0, maximum: 3000 } }, required: ["rpm"], additionalProperties: false };

const pump = {
  id: "pump-1", type: "equipment.pump", name: "Feed pump", location: "plant-room",
  staleAfterSeconds: 30, reportEverySeconds: 5,
  properties: { rpm: { schema: { type: "number", minimum: 0 }, unit: "rpm" }, bearingC: { schema: { type: "number" }, unit: "°C", path: "bearing.c" } },
};
const alarm = { type: "object", properties: { alarmId: { type: "string" }, code: { type: "string" }, ts: { type: "string" } }, required: ["code"] };
const setSpeed = { description: "Set the pump's speed", effect: "actuation", input: rpm, output: rpm, timeoutSeconds: 3, requires: ["pumps.operate"] };
const readSpeed = { description: "Measure the speed now", effect: "read", input: none, output: rpm, timeoutSeconds: 3 };
const room = { id: "plant-room", type: "space.room", name: "Plant room", labels: { floor: "B1" } };

const mqtt = (url: string) => ({
  connections: { plant: { protocol: "mqtt", url, credential: "connection-1", clientId: "facility" } },
  resources: [room, {
    ...pump, connection: "plant", state: "plant/pump-1/telemetry", timePath: "ts", replies: "plant/pump-1/replies",
    availability: { source: "plant/pump-1/status", online: "online", offline: "offline" },
    events: { "alarm.raised": { source: "plant/pump-1/alarms", data: alarm, idPath: "alarmId", atPath: "ts" } },
    capabilities: { setSpeed: { ...setSpeed, target: "plant/pump-1/commands" }, readSpeed: { ...readSpeed, target: "plant/pump-1/commands" } },
  }],
});

const http = (url: string) => ({
  connections: { gateway: { protocol: "http", url, credential: "connection-1", pollSeconds: 1, submitters: ["gateway:plant"] } },
  resources: [room, {
    ...pump, connection: "gateway", state: "/pumps/1",
    events: { "alarm.raised": { data: alarm, atPath: "ts" } },
    capabilities: { setSpeed: { ...setSpeed, target: "/pumps/1/commands" }, readSpeed: { ...readSpeed, target: "/pumps/1/commands" } },
  }],
});

const url = process.env.PLANT_URL ?? "mqtt://127.0.0.1:1883";
export const plant = url.startsWith("http") ? http(url) : mqtt(url);
