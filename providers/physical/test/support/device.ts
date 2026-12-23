/** A pump with an MQTT client of its own (MQTT.js, not this package's session), and one behind an HTTP gateway. */
import { createServer, type IncomingMessage, type Server } from "node:http";
import { connectAsync, type MqttClient } from "mqtt";
import { DEVICE_CREDENTIAL } from "./broker.js";

export type Behaviour = "complete" | "accept" | "reject" | "fail" | "silent" | "nonsense";
export interface Command { id: string; capability: string; input: Record<string, any>; expiresAt: string }

const answerTo = (c: Command, b: Behaviour) =>
  b === "reject" ? { id: c.id, status: "rejected", error: { code: "LOCKED_OUT", message: "Lockout is on" } }
    : b === "fail" ? { id: c.id, status: "failed", error: { code: "STALLED", message: "Motor stalled" } }
      : b === "accept" ? { id: c.id, status: "accepted" }
        : b === "nonsense" ? { id: c.id, status: "completed", output: { rpm: "fast" } }
          : { id: c.id, status: "completed", output: { rpm: c.capability === "readSpeed" ? 1450 : c.input.rpm } };

export class MqttPump {
  readonly commands: Command[] = [];
  behaviour: Behaviour = "complete";
  private constructor(readonly client: MqttClient) {}

  static async connect(port: number): Promise<MqttPump> {
    const [username, password] = DEVICE_CREDENTIAL.split(":") as [string, string];
    const client = await connectAsync({ host: "127.0.0.1", port, protocol: "mqtt", protocolVersion: 5, username, password, reconnectPeriod: 100, will: { topic: "plant/pump-1/status", payload: Buffer.from("offline"), qos: 1, retain: true } });
    const pump = new MqttPump(client);
    client.on("message", (topic, payload) => {
      if (topic !== "plant/pump-1/commands") return;
      const command = JSON.parse(payload.toString()) as Command;
      pump.commands.push(command);
      if (pump.behaviour !== "silent") void pump.reply(answerTo(command, pump.behaviour));
    });
    await client.subscribeAsync("plant/pump-1/commands", { qos: 1 });
    const online = () => client.publishAsync("plant/pump-1/status", "online", { qos: 1, retain: true });
    client.on("connect", () => void online().catch(() => undefined));
    await online();
    return pump;
  }

  reply(body: unknown): Promise<unknown> { return this.client.publishAsync("plant/pump-1/replies", JSON.stringify(body), { qos: 1 }); }
  telemetry(body: unknown, retain = false): Promise<unknown> { return this.client.publishAsync("plant/pump-1/telemetry", JSON.stringify(body), { qos: 0, retain }); }
  alarm(body: unknown): Promise<unknown> { return this.client.publishAsync("plant/pump-1/alarms", JSON.stringify(body), { qos: 1 }); }
  /** Power cut: the broker publishes its last will. */
  async crash(): Promise<void> { const c = this.client; c.options.reconnectPeriod = 0; c.stream.destroy(); await new Promise((r) => setTimeout(r, 50)); await c.endAsync(true).catch(() => undefined); }
  async leave(): Promise<void> { await this.client.endAsync(); }
}

export class HttpGateway {
  readonly commands: Command[] = [];
  readonly keys: string[] = [];
  behaviour: Behaviour | "drop" | "error" | "redirect" = "complete";
  state: { status: number; body: unknown } = { status: 200, body: { rpm: 1450, bearing: { c: 61.5 } } };
  unauthorized = 0;
  #server: Server | null = null;
  port = 0;
  constructor(readonly authorization = "Bearer gw-secret-8812") {}

  async up(): Promise<void> {
    this.#server = createServer((req, res) => void this.#handle(req, res));
    await new Promise<void>((resolve) => this.#server!.listen(this.port, "127.0.0.1", resolve));
    this.port = (this.#server.address() as { port: number }).port;
  }
  async down(): Promise<void> {
    const server = this.#server;
    this.#server = null;
    server?.closeAllConnections();
    if (server) await new Promise((resolve) => server.close(resolve));
  }
  async #handle(req: IncomingMessage, res: import("node:http").ServerResponse) {
    if (req.headers.authorization !== this.authorization) { this.unauthorized++; res.writeHead(401).end(); return; }
    const json = (status: number, body: unknown) => res.writeHead(status, { "content-type": "application/json" }).end(JSON.stringify(body));
    if (req.method === "GET" && req.url === "/devices") return json(200, [{ id: "pump-9", type: "equipment.pump", name: "Unregistered" }, "junk"]);
    if (req.method === "GET") return json(this.state.status, this.state.body);
    let text = "";
    for await (const chunk of req) text += chunk;
    const command = JSON.parse(text) as Command;
    this.commands.push(command);
    this.keys.push(String(req.headers["idempotency-key"]));
    if (this.behaviour === "drop") return void req.socket.destroy();
    if (this.behaviour === "silent") return;
    if (this.behaviour === "error") return json(502, {});
    if (this.behaviour === "redirect") return void res.writeHead(307, { location: "http://169.254.169.254/latest" }).end();
    return json(this.behaviour === "accept" ? 202 : 200, answerTo(command, this.behaviour));
  }
}
