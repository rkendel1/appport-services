/**
 * The lab's devices, simulated: what the physical world would do on the broker. It is not part of the integration and
 * holds no AppPort code. It publishes the bench temperature, keeps the sign's last line, and runs the fan, answering
 * each fan command once per id as a device that confirms must (resources-1 §5).
 *
 *   node host/device.mjs mqtt://127.0.0.1:1883 device:device-password
 */
import mqtt from "mqtt";

export async function startDevices({ brokerUrl, credential }) {
  const [username, password] = credential.split(":");
  const client = mqtt.connect(brokerUrl, { protocolVersion: 5, clientId: `lab-devices-${process.pid}`, username, password });
  await new Promise((resolve, reject) => { client.once("connect", resolve); client.once("error", reject); });
  const state = { celsius: 22.5, rpm: 0, sign: null, commands: [] };
  const done = new Map();
  const publish = (topic, body, options = {}) => client.publishAsync(topic, JSON.stringify(body), { qos: 1, ...options });
  const report = () => Promise.all([
    publish("lab/bench-temp/telemetry", { c: state.celsius, ts: new Date().toISOString() }, { retain: true }),
    publish("lab/vent-fan/telemetry", { rpm: state.rpm, ts: new Date().toISOString() }, { retain: true })
  ]);
  await client.subscribeAsync(["lab/status-sign/text", "lab/vent-fan/commands"], { qos: 1 });
  client.on("message", async (topic, payload) => {
    let body;
    try { body = JSON.parse(payload.toString("utf8")); } catch { return; }
    if (topic === "lab/status-sign/text") { state.sign = body.text; return; }
    // A command: act at most once per id, and never after it expired.
    if (done.has(body.id)) return publish("lab/vent-fan/replies", done.get(body.id));
    if (Date.parse(body.expiresAt) < Date.now()) return;
    state.commands.push(body);
    const rpm = body.capability === "stop" ? 0 : body.input.rpm;
    state.rpm = rpm;
    const reply = { id: body.id, status: "completed", ...(body.capability === "setSpeed" ? { output: { rpm } } : {}) };
    done.set(body.id, reply);
    await publish("lab/vent-fan/replies", reply);
    await report();
  });
  await report();
  const tick = setInterval(() => { state.celsius = Math.round((state.celsius + (Math.random() - 0.5) * 0.2) * 10) / 10; void report(); }, 1000);
  return { state, close: async () => { clearInterval(tick); await client.endAsync(); } };
}

if (import.meta.url === `file://${process.argv[1]}`) {
  const [brokerUrl = "mqtt://127.0.0.1:1883", credential = process.env.LAB_DEVICE_CREDENTIAL ?? "device:device-password"] = process.argv.slice(2);
  const devices = await startDevices({ brokerUrl, credential });
  console.error(`lab devices on ${brokerUrl}`);
  process.on("SIGINT", async () => { await devices.close(); process.exit(0); });
}
