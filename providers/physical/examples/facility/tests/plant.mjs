/** The plant of examples/plant, whole: a real broker or an HTTP gateway, its pumps, AuthBoundry and AppPort Services. */
import { mkdtempSync, rmSync } from "node:fs";
import { createServer } from "node:http";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { Broker, DEVICE_CREDENTIAL, freePort, PROVIDER_CREDENTIAL } from "../../../dist/test/support/broker.js";
import { startGateway } from "../../plant/devices/gateway.mjs";
import { startPump } from "../../plant/devices/pump.mjs";
import { startPlant } from "../../plant/host.mjs";

const NEEDS = ["physical.resources.list", "physical.resources.state", "physical.events.read", "physical.actuate"];

export class Plant {
  log = [];
  static async start(protocol, { staleAfterSeconds = 30, pumps = ["pump-1", "pump-2", "pump-9"] } = {}) {
    const plant = new Plant();
    plant.protocol = protocol;
    plant.dir = mkdtempSync(join(tmpdir(), "plant-"));
    plant.staleAfterSeconds = staleAfterSeconds;
    try {
      if (protocol === "mqtt") {
        plant.broker = await Broker.start();
        plant.devices = `mqtt://127.0.0.1:${plant.broker.port}`;
        plant.login = PROVIDER_CREDENTIAL;
        plant.pumps = Object.fromEntries(await Promise.all(pumps.map(async (id) => [id, await startPump(plant.devices, DEVICE_CREDENTIAL, { id, everyMs: 300 })])));
      } else {
        plant.login = "Bearer gateway-secret-of-the-plant";
        plant.gateway = await startGateway(plant.login);
        plant.devices = plant.gateway.url;
        plant.pumps = Object.fromEntries(pumps.map((id) => [id, plant.gateway.pump(id)]));
      }
      plant.port = await freePort();
      await plant.up();
      return plant;
    } catch (error) { await plant.stop(); throw error; }
  }
  async up() {
    this.host = await startPlant({ dir: this.dir, url: this.devices, login: this.login, port: this.port, staleAfterSeconds: this.staleAfterSeconds, log: (line) => this.log.push(line) });
    this.tokens = { ...this.tokens, ...this.host.issued };
  }
  async down() { const { host } = this; this.host = null; await host?.close(); }
  /** What an application's operator writes: which capability is whose, and with which credential. */
  bindings(application, { url = `http://127.0.0.1:${this.port}/appport`, without = [] } = {}) {
    return NEEDS.map((capability) => ({ capability, version: 1, provider: { applicationId: "plant", url }, credential: this.tokens[application], ...(url.startsWith("http:") ? { insecureLoopback: true } : {}), ...(without.includes(capability) ? {} : { grant: { id: "plant" } }) }));
  }
  async stop() {
    await this.down();
    for (const pump of Object.values(this.pumps ?? {})) await pump.stop?.();
    await this.gateway?.stop();
    await this.broker?.stop();
    rmSync(this.dir, { recursive: true, force: true });
  }
}

/** Stands between an application and the plant, to lose, repeat or reorder what the plant answers. */
export async function between(plant, change) {
  const server = createServer(async (req, res) => {
    let text = "";
    for await (const chunk of req) text += chunk;
    try {
      const { host, "content-length": _length, connection, ...headers } = req.headers;
      const answer = await fetch(`http://127.0.0.1:${plant.port}${req.url}`, { method: req.method, headers, ...(text ? { body: text } : {}) });
      let body = await answer.text();
      const asked = text ? JSON.parse(text) : {};
      if (asked.capability) { const said = await change(asked, JSON.parse(body)); if (!said) return void req.socket.destroy(); body = JSON.stringify(said); }
      res.writeHead(answer.status, { "content-type": answer.headers.get("content-type") ?? "application/json" }).end(body);
    } catch { req.socket.destroy(); }
  });
  await new Promise((done) => server.listen(0, "127.0.0.1", done));
  return { url: `http://127.0.0.1:${server.address().port}/appport`, close: () => new Promise((done) => { server.closeAllConnections(); server.close(done); }) };
}
