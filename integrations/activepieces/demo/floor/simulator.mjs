/**
 * SIMULATED HARDWARE. A stand-in for the ESP32 in `../firmware`, for development and tests without one: an MQTT client of
 * its own that keeps the same rules and says `hardware: "simulator"` in every report, which the board shows.
 * It proves nothing about a servo, a beam or a label reader.
 *
 *   FLOOR_BROKER=mqtt://127.0.0.1:1883 STATION_LOGIN=station:secret node floor/simulator.mjs
 *
 * `POST /place {"package":"PKG-1001"}` puts a package on the pad, `/remove` takes it off, `/override {"active":true}` turns
 * the switch, `/power {"on":false}` pulls the plug, `/fault {"kind":"silent"|"stuck"|null}` breaks it.
 */
import { randomUUID } from "node:crypto";
import { createServer } from "node:http";
import { pathToFileURL } from "node:url";
import { connect } from "mqtt";

const TRAVEL_MS = 1200;
const SWING_MS = 250;

export async function startSimulator({ broker, login, id = "station-1", port = 0 }) {
  const [username, password] = login.split(":");
  const topic = (what) => `floor/${id}/${what}`;
  const state = { hardware: "simulator", intake: { present: false, code: "" }, gate: "home", override: false, light: "ready", display: { line1: "STATION 1", line2: "READY" } };
  const answered = new Map();
  const acted = [];
  let fault = null, client = null, closing = null, passing = Promise.resolve();

  const send = (what, body, options = { qos: 1 }) => client?.connected && client.publish(topic(what), typeof body === "string" ? body : JSON.stringify(body), options);
  const report = () => send("state", { ts: new Date().toISOString(), ...state }, { qos: 0, retain: true });
  const event = (what, body) => send(what, { eventId: `${id}-${randomUUID()}`, ts: new Date().toISOString(), ...body });
  const home = () => { clearTimeout(closing); state.gate = "home"; report(); };

  const refuse = (code, message) => ({ status: "rejected", error: { code, message } });
  const operations = {
    look: () => ({ status: "completed", output: { ...state.intake } }),
    signal: ({ state: light }) => { state.light = light; return { status: "completed" }; },
    show: ({ line1, line2 }) => { state.display = { line1, line2 }; return { status: "completed" }; },
    async route({ package: code, lane, openSeconds = 4 }) {
      if (state.override) return refuse("MANUAL_OVERRIDE", "The manual override is on");
      if (state.gate !== "home") return refuse("GATE_BUSY", "The gate is not at home");
      if (!state.intake.present) return refuse("NO_PACKAGE", "No package is on the pad");
      if (state.intake.code !== code) return refuse("WRONG_PACKAGE", `${state.intake.code || "An unread package"} is on the pad, not ${code}`);
      acted.push({ code, lane });
      await new Promise((r) => setTimeout(r, SWING_MS));
      state.gate = lane;
      closing = setTimeout(home, openSeconds * 1000);
      // Once the lane's sensor has seen it, the gate has nothing left to be open for.
      if (fault !== "stuck") passing = new Promise((passed) => setTimeout(() => { state.intake = { present: false, code: "" }; home(); event("confirmed", { package: code, lane }); passed(); }, TRAVEL_MS));
      return { status: "completed", output: { lane, openSeconds } };
    },
  };

  async function obey(command) {
    // The two rules of a device: act once for an id, and never on a command that has expired.
    if (!answered.has(command.id)) {
      if (Date.parse(command.expiresAt) < Date.now()) return;
      answered.set(command.id, Promise.resolve(operations[command.capability]?.(command.input) ?? refuse("UNSUPPORTED", "No such operation")));
      if (answered.size > 200) answered.delete(answered.keys().next().value);
    }
    const answer = await answered.get(command.id);
    report();
    if (fault !== "silent") send("replies", { id: command.id, ...answer });
  }

  function power(on) {
    if (on === (client !== null)) return;
    if (!on) { client.options.reconnectPeriod = 0; client.stream.destroy(); client.end(true); client = null; home(); return; }
    client = connect(broker, { username, password, protocolVersion: 5, clientId: id, clean: true, reconnectPeriod: 500, will: { topic: topic("status"), payload: Buffer.from("offline"), qos: 1, retain: true } });
    client.on("error", () => undefined);
    client.on("message", (_, payload) => void obey(JSON.parse(payload.toString())));
    client.on("connect", () => client.subscribe(topic("commands"), { qos: 1 }, () => { send("status", "online", { qos: 1, retain: true }); report(); }));
  }
  power(true);
  const reports = setInterval(report, 2000);

  const controls = {
    // Whoever puts packages down waits until the one before it is through.
    place: ({ package: code = "" }) => passing.then(() => { state.intake = { present: true, code }; report(); event("arrived", { package: code }); }),
    remove: () => { state.intake = { present: false, code: "" }; report(); },
    override: ({ active }) => { state.override = active === true; if (active) home(); report(); event("override", { active: active === true }); },
    power: ({ on }) => power(on === true),
    fault: ({ kind = null }) => { fault = kind; },
    // The broker may deliver a message twice, and so may this: the same event again, under its own id.
    repeat: ({ package: code, eventId }) => send("arrived", { eventId, ts: new Date().toISOString(), package: code }),
  };
  const server = createServer(async (req, res) => {
    let text = "";
    for await (const chunk of req) text += chunk;
    const control = req.method === "POST" ? controls[req.url.slice(1)] : undefined;
    control?.(text ? JSON.parse(text) : {});
    res.writeHead(control || req.method === "GET" ? 200 : 404, { "content-type": "application/json" }).end(JSON.stringify({ ...state, power: client !== null, fault, acted }));
  });
  await new Promise((resolve) => server.listen(port, "127.0.0.1", resolve));
  return {
    url: `http://127.0.0.1:${server.address().port}`, state, acted, controls,
    async close() { clearInterval(reports); clearTimeout(closing); await new Promise((r) => (client ? client.end(false, {}, r) : r())); server.close(); },
  };
}

if (import.meta.url === pathToFileURL(process.argv[1] ?? "").href) {
  const { url } = await startSimulator({ broker: process.env.FLOOR_BROKER ?? "mqtt://127.0.0.1:1883", login: process.env.STATION_LOGIN ?? "station:station", port: Number(process.env.PORT ?? 4701) });
  console.log(`SIMULATED station-1 at ${url}`);
}
