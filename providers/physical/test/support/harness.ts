/** The provider in AppPort's own pipeline, hosted as an application would host it. */
import { createApplication, instantiateProvider, MemoryExternalCallRecorder, MemoryIdempotencyStore } from "@appport/core";
import { permissionAuthorizer } from "@appport/authorization";
import { createRequest, newRequestId } from "@appport/protocol";
import { physical, type PhysicalConfiguration } from "../../src/index.js";
import type { Broker } from "./broker.js";

export const ALL = ["physical.read", "physical.query", "physical.advise", "physical.actuate", "physical.consume", "physical.submit", "physical.monitor"];

export class Refused extends Error {
  constructor(readonly code: string, message: string, readonly details: Record<string, any>) { super(`${code}: ${message}`); }
}

export interface CallOptions { key?: string; permissions?: readonly string[]; id?: string; attributes?: Record<string, unknown>; signal?: AbortSignal }

export async function host(config: PhysicalConfiguration, credentials: Record<string, string> = {}) {
  const log: string[] = [];
  const write = (level: string) => (message: string) => void log.push(`${level} ${message}`);
  const checked = physical.configuration!.validate(config);
  if (!checked.ok) throw new Error(JSON.stringify(checked.issues));
  const instance = await physical.start({ name: "physical", config: checked.value, credential: async (id) => credentials[id] ?? null, log: { info: write("info"), warn: write("warn"), error: write("error") }, signal: new AbortController().signal });
  const recorder = new MemoryExternalCallRecorder();
  const application = createApplication({
    application: { id: "test.physical", name: "Test", version: "1.0.0" },
    capabilities: instantiateProvider(physical, instance, { name: "physical", recorder }),
    authorizer: permissionAuthorizer(), idempotency: new MemoryIdempotencyStore()
  });
  async function call<T = any>(name: string, input: unknown = {}, o: CallOptions = {}): Promise<T> {
    const response: any = await application.handleRequest(
      { ...createRequest({ requestId: newRequestId(), capability: { name, version: 1 }, input: input as never }), ...(o.key ? { idempotencyKey: o.key } : {}) },
      { ...(o.signal ? { signal: o.signal } : {}), session: { id: "s", applicationId: "test.physical", createdAt: new Date().toISOString(), principal: { id: o.id ?? "ada", type: "user", attributes: (o.attributes ?? {}) as never }, permissions: o.permissions ?? ALL } } as never
    );
    if (!response.ok) throw new Refused(response.error.code, response.error.message, response.error.details ?? {});
    return response.output;
  }
  return { instance, records: () => [...recorder.calls.values()], application, log, call, close: () => instance.close!() as Promise<void> };
}
export type Host = Awaited<ReturnType<typeof host>>;

export async function until<T>(what: string, check: () => T | Promise<T>, timeoutMs = 8000): Promise<Exclude<NonNullable<T>, false>> {
  const end = Date.now() + timeoutMs;
  for (;;) {
    const value = await check();
    if (value) return value as Exclude<NonNullable<T>, false>;
    if (Date.now() > end) throw new Error(`timed out waiting for ${what}`);
    await new Promise((r) => setTimeout(r, 20));
  }
}

const NONE = { type: "object", properties: {}, additionalProperties: false };
const RPM = { type: "object", properties: { rpm: { type: "integer", minimum: 0, maximum: 3000 } }, required: ["rpm"], additionalProperties: false };

/** What the application is told of the pump. The same over both protocols; only where it is reached differs. */
const pump = (where: { target: string; read: string }) => ({
  id: "pump-1", type: "equipment.pump", name: "Feed pump", location: "hall-a", labels: { line: "3" }, identifiers: ["nfc:04a22b1c5d6e80"],
  properties: { rpm: { schema: { type: "number", minimum: 0 }, unit: "rpm" }, bearingC: { schema: { type: "number" }, unit: "Cel", path: "bearing.c" } },
  capabilities: {
    setSpeed: { description: "Set the speed", effect: "actuation" as const, input: RPM, output: RPM, target: where.target, timeoutSeconds: 0.6 },
    readSpeed: { description: "Read the speed now", effect: "read" as const, input: NONE, output: RPM, target: where.read, timeoutSeconds: 0.6 }
  }
});
const ALARM = { type: "object", properties: { alarmId: { type: "string" }, code: { type: "string" }, ts: { type: "string" } }, required: ["code"] };

export function mqttPlant(broker: Pick<Broker, "port">, over: { pump?: Record<string, unknown>; root?: Partial<PhysicalConfiguration>; connection?: Record<string, unknown> } = {}): PhysicalConfiguration {
  return {
    connections: { plant: { protocol: "mqtt", url: `mqtt://127.0.0.1:${broker.port}`, credential: "connection-1", clientId: "physical-test", discovery: "announce/+", ...over.connection } },
    resources: [
      { id: "hall-a", type: "space.hall", name: "Hall A" },
      { ...pump({ target: "plant/pump-1/commands", read: "plant/pump-1/commands" }), connection: "plant", state: "plant/pump-1/telemetry", timePath: "ts",
        availability: { source: "plant/pump-1/status", online: "online", offline: "offline" }, replies: "plant/pump-1/replies",
        events: { "alarm.raised": { source: "plant/pump-1/alarms", data: ALARM, idPath: "alarmId", atPath: "ts" } }, ...over.pump },
      { id: "sign-1", type: "display.sign", name: "Andon sign", connection: "plant", capabilities: { show: { description: "Show a message", effect: "advisory", format: "input", input: { type: "object", properties: { text: { type: "string", maxLength: 40 } }, required: ["text"], additionalProperties: false }, target: "plant/sign-1/text" } } }
    ],
    ...over.root
  } as PhysicalConfiguration;
}

export function httpPlant(port: number, over: { pump?: Record<string, unknown>; connection?: Record<string, unknown> } = {}): PhysicalConfiguration {
  return {
    connections: { gateway: { protocol: "http", url: `http://127.0.0.1:${port}`, credential: "connection-1", pollSeconds: 0.1, discovery: "/devices", submitters: ["gateway-1"], ...over.connection } },
    resources: [
      { id: "hall-a", type: "space.hall", name: "Hall A" },
      { ...pump({ target: "/pumps/1/commands", read: "/pumps/1/commands" }), connection: "gateway", state: "/pumps/1",
        events: { "alarm.raised": { data: ALARM, atPath: "ts" } }, ...over.pump }
    ]
  } as PhysicalConfiguration;
}
