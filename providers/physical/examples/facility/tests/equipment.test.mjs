/** Example 2: a connected pump. Its readings, its alarms, and changing its speed with a result that belongs to the request. */
import { test } from "node:test";
import assert from "node:assert/strict";
import { HttpGateway } from "../../../dist/test/support/device.js";
import { api } from "../feltkit/_generated/api.ts";
import { App, eventually } from "./app.mjs";
import { Broker, plantEnv, pumpOn } from "./plant.mjs";

const resource = "pump-1";
const setSpeed = (rpm) => ({ resource, capability: "setSpeed", input: { rpm } });

test("an MQTT pump: observed, operated by who may, and remembered", async () => {
  const broker = await Broker.start();
  const pump = await pumpOn(broker);
  const app = await App.start(plantEnv(broker));
  try {
    const [olga, tariq, vera] = [await app.as("olga"), await app.as("tariq"), await app.as("vera")];
    const seen = await eventually(async () => { const r = await tariq.action(api.equipment.look, { resource }); return r.state.availability === "connected" && r; }, "the pump's first report");
    assert.equal(seen.state.properties.rpm.value, 1450);
    assert.deepEqual(seen.about.capabilities.map((c) => [c.name, c.effect]).sort(), [["readSpeed", "read"], ["setSpeed", "actuation"]]);

    // Asked, acted on, and answered: one record from request to result.
    const done = await olga.action(api.equipment.operate, setSpeed(900));
    assert.equal(done.status, "completed");
    assert.deepEqual([pump.rpm, pump.commands.length], [900, 1]);
    const command = async (id) => (await olga.query(api.equipment.activity, { resource })).commands.find((c) => c.id === id);
    const kept = await command(done.id);
    assert.deepEqual([kept.status, kept.requestedBy, kept.invocation], ["completed", "olga", pump.commands[0].id]);
    await eventually(async () => (await tariq.action(api.equipment.look, { resource })).state.properties.rpm.value === 900, "the new speed");

    // Who may look may not operate, who may not look sees nothing, and a bad value never leaves.
    await assert.rejects(tariq.action(api.equipment.operate, setSpeed(100)), { code: "FORBIDDEN" });
    await assert.rejects(vera.action(api.equipment.look, { resource }), { code: "FORBIDDEN" });
    assert.equal((await olga.action(api.equipment.operate, setSpeed(9000))).status, "refused");

    // An agent with the operator's own permissions can look, and is refused by the pump's declaration.
    const agent = await app.agent("assistant");
    assert.equal((await agent.action(api.equipment.look, { resource })).state.properties.rpm.value, 900);
    const refused = await agent.action(api.equipment.operate, setSpeed(100));
    assert.equal(refused.status, "refused");
    assert.match(refused.reason, /agent/i);
    assert.equal(pump.commands.length, 1, "none of these reached the pump");

    // Too fast: the pump raises an alarm, which arrives as an event of the pump's.
    await olga.action(api.equipment.operate, setSpeed(2800));
    const happened = (type) => eventually(async () => (await olga.query(api.equipment.activity, { resource })).events.find((e) => e.type === type), type);
    assert.equal((await happened("alarm.raised")).data.code, "OVERSPEED");

    // No answer in time is not a failure and not a success; the pump's late word settles it.
    pump.answers = false;
    const silent = await olga.action(api.equipment.operate, setSpeed(1200));
    assert.equal(silent.status, "unknown");
    await pump.reply({ id: pump.commands.at(-1).id, status: "completed", output: { rpm: 1200 } });
    await eventually(async () => (await command(silent.id)).status === "completed", "the late answer");
    pump.answers = true;

    // The application is killed. What happens meanwhile is waiting for it, and is stored once.
    await app.down("SIGKILL");
    await pump.alarm("BEARING_HOT", "while-away");
    await pump.alarm("BEARING_HOT", "while-away");
    await app.up();
    const back = await app.as("olga");
    await eventually(async () => (await back.query(api.equipment.activity, { resource })).events.some((e) => e.data.alarmId === "while-away"), "the alarm raised while away");
    const { events, commands } = await back.query(api.equipment.activity, { resource });
    assert.equal(events.filter((e) => e.data.alarmId === "while-away").length, 1);
    assert.equal(commands.length, 5, "every request that was made, and no other");
    assert.equal(pump.commands.length, 3, "a restart repeats nothing");

    // The broker goes and comes back; the pump goes.
    await broker.down();
    await eventually(async () => (await back.action(api.equipment.look, { resource })).state.availability === "unavailable", "the loss of the broker");
    assert.equal((await back.action(api.equipment.operate, setSpeed(500))).status, "refused");
    await broker.up();
    await eventually(async () => (await back.action(api.equipment.look, { resource })).state.availability === "connected", "the broker's return");
    await eventually(async () => (await back.action(api.equipment.operate, setSpeed(700))).status === "completed", "the pump's return");
    assert.equal(pump.rpm, 700);

    assert.ok(!app.output.includes("pw-provider"), "the broker's password is not in the output");
  } finally { await pump.stop(); await app.stop(); await broker.stop(); }
});

test("the same application over HTTP: only the operator's configuration differs", async () => {
  const gateway = new HttpGateway();
  await gateway.up();
  const app = await App.start({ PLANT_URL: `http://127.0.0.1:${gateway.port}`, FELTKIT_CREDENTIAL_PLANT: gateway.authorization });
  try {
    const olga = await app.as("olga");
    await eventually(async () => (await olga.action(api.equipment.look, { resource })).state.properties.rpm?.value === 1450, "the gateway's first answer");
    const done = await olga.action(api.equipment.operate, setSpeed(900));
    assert.equal(done.status, "completed");
    assert.deepEqual([gateway.commands.length, gateway.commands[0].input], [1, { rpm: 900 }]);
    assert.equal((await olga.query(api.equipment.activity, { resource })).commands[0].status, "completed");

    // Over HTTP the gateway hands events over itself, under its own identity and each event's id.
    const push = (as, key) => as.invoke("physical.events.submit", { resource, type: "alarm.raised", data: { code: "LEAK" } }, { idempotencyKey: key });
    const plantGateway = await app.service("gateway:plant", "gateway");
    const other = await app.service("gateway:other", "gateway");
    await Promise.all([push(plantGateway, "leak-1"), push(plantGateway, "leak-1")]);
    await assert.rejects(push(other, "leak-2"), { code: "FORBIDDEN" });
    await assert.rejects(push(olga, "leak-3"), { code: "FORBIDDEN" });
    const alarms = (await olga.query(api.equipment.activity, { resource })).events.filter((e) => e.type === "alarm.raised");
    assert.deepEqual(alarms.map((e) => [e.data.code, e.provenance.protocol]), [["LEAK", "http"]]);
  } finally { await app.stop(); await gateway.down(); }
});
