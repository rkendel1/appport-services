/**
 * A pump to try the example against. It speaks MQTT with a client of its own and knows nothing of AppPort: it reports
 * every two seconds, answers commands, and raises an alarm when run too fast.
 *
 *   PUMP_BROKER=mqtt://127.0.0.1:1883 PUMP_LOGIN=pump:secret node devices/pump.mjs
 */
import { connectAsync } from "mqtt";
import { pathToFileURL } from "node:url";

export async function startPump(url, login, { everyMs = 2000, log = () => {} } = {}) {
  const [username, password] = (login ?? "").split(":");
  const pump = { rpm: 1450, answers: true, commands: [] };
  const seen = new Set();
  const client = await connectAsync(url, { protocolVersion: 5, ...(login ? { username, password } : {}), reconnectPeriod: 250, will: { topic: "plant/pump-1/status", payload: Buffer.from("offline"), qos: 1, retain: true } });
  const say = (topic, body, options) => client.publishAsync(`plant/pump-1/${topic}`, typeof body === "string" ? body : JSON.stringify(body), { qos: 1, ...options });
  pump.report = () => say("telemetry", { rpm: pump.rpm, bearing: { c: 40 + pump.rpm / 60 }, ts: new Date().toISOString() }, { qos: 0, retain: true });
  pump.alarm = (code, alarmId = `${Date.now()}`) => say("alarms", { alarmId, code, ts: new Date().toISOString() });
  pump.reply = (body) => say("replies", body);
  client.on("message", async (_topic, payload) => {
    const command = JSON.parse(payload.toString());
    // The two rules a device keeps: act once for an id, and never after its time.
    if (seen.has(command.id) || Date.parse(command.expiresAt) < Date.now()) return;
    seen.add(command.id);
    pump.commands.push(command);
    log(`command ${command.capability} ${JSON.stringify(command.input)}`);
    if (command.capability === "setSpeed") {
      pump.rpm = command.input.rpm;
      await pump.report();
      if (pump.rpm > 2500) await pump.alarm("OVERSPEED", command.id);
    }
    if (pump.answers) await pump.reply({ id: command.id, status: "completed", output: { rpm: pump.rpm } });
  });
  client.on("connect", () => void say("status", "online", { retain: true }));
  await client.subscribeAsync("plant/pump-1/commands", { qos: 1 });
  await say("status", "online", { retain: true });
  await pump.report();
  const timer = setInterval(() => void pump.report().catch(() => {}), everyMs);
  pump.stop = async () => { clearInterval(timer); await client.endAsync(); };
  return pump;
}

if (import.meta.url === pathToFileURL(process.argv[1] ?? "").href) {
  await startPump(process.env.PUMP_BROKER ?? "mqtt://127.0.0.1:1883", process.env.PUMP_LOGIN, { log: console.log });
  console.log("pump-1 is running; Ctrl-C to stop");
}
