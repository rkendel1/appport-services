/**
 * A pump to try things against. It speaks MQTT with a client of its own and knows nothing of AppPort: it reports, answers
 * commands, and raises an alarm when run too fast. Its faults are the ones a real one has.
 *
 *   PUMP_BROKER=mqtt://127.0.0.1:1883 PUMP_LOGIN=pump:secret node devices/pump.mjs [pump-1]
 */
import { connectAsync } from "mqtt";
import { pathToFileURL } from "node:url";

export async function startPump(url, login, { id = "pump-1", everyMs = 2000, rpm = 1450, log = () => {} } = {}) {
  const [username, password] = (login ?? "").split(":");
  const pump = {
    id, rpm, bearingC: null, commands: [],
    /** false: it acts and never says so. */
    answers: true,
    /** true: it says it did, and its impeller does not move. */
    stuck: false,
  };
  const seen = new Set();
  let client, timer;
  const say = (topic, body, options) => client.publishAsync(`plant/${id}/${topic}`, typeof body === "string" ? body : JSON.stringify(body), { qos: 1, ...options });
  pump.report = (at = new Date()) => say("telemetry", { rpm: pump.rpm, bearing: { c: pump.bearingC ?? 40 + pump.rpm / 60 }, ts: at.toISOString() }, { qos: 0, retain: true });
  pump.alarm = (code, { alarmId = `${Date.now()}`, at = new Date() } = {}) => say("alarms", { alarmId, code, ts: at.toISOString() });
  pump.reply = (body) => say("replies", body);
  const act = async (payload) => {
    const command = JSON.parse(payload.toString());
    // The two rules a device keeps: act once for an id, and never after its time.
    if (seen.has(command.id) || Date.parse(command.expiresAt) < Date.now()) return;
    seen.add(command.id);
    pump.commands.push(command);
    log(`command ${command.capability} ${JSON.stringify(command.input)}`);
    if (command.capability === "setSpeed" && !pump.stuck) {
      pump.rpm = command.input.rpm;
      await pump.report();
      if (pump.rpm > 2500) await pump.alarm("OVERSPEED", { alarmId: command.id });
    }
    if (pump.answers) await pump.reply({ id: command.id, status: "completed", output: { rpm: pump.stuck ? command.input.rpm : pump.rpm } });
  };
  pump.on = async () => {
    client = await connectAsync(url, { protocolVersion: 5, ...(login ? { username, password } : {}), reconnectPeriod: 250, will: { topic: `plant/${id}/status`, payload: Buffer.from("offline"), qos: 1, retain: true } });
    client.on("message", (_topic, payload) => void act(payload).catch((error) => log(String(error))));
    client.on("connect", () => void say("status", "online", { retain: true }).catch(() => {}));
    client.on("error", () => {});
    await client.subscribeAsync(`plant/${id}/commands`, { qos: 1 });
    await say("status", "online", { retain: true });
    await pump.report();
    timer = setInterval(() => { if (client.connected) void pump.report().catch(() => {}); }, everyMs);
  };
  /** Pulls the plug: the broker says so for it. */
  pump.cut = async () => { clearInterval(timer); client.options.reconnectPeriod = 0; client.stream.destroy(); await client.endAsync(true); };
  pump.stop = async () => { clearInterval(timer); await client.endAsync(true); };
  await pump.on();
  return pump;
}

if (import.meta.url === pathToFileURL(process.argv[1] ?? "").href) {
  const id = process.argv[2] ?? "pump-1";
  await startPump(process.env.PUMP_BROKER ?? "mqtt://127.0.0.1:1883", process.env.PUMP_LOGIN, { id, log: console.log });
  console.log(`${id} is running; Ctrl-C to stop`);
}
