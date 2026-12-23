/** Example 3: a room as one thing: what is in it, what of that is connected, what can be done and what needs doing. */
import { test } from "node:test";
import assert from "node:assert/strict";
import { api } from "../feltkit/_generated/api.ts";
import { App, eventually } from "./app.mjs";
import { Broker, plantEnv, pumpOn } from "./plant.mjs";

test("a plant room: its label leads to its assets, its equipment's state and capabilities, and open work", async () => {
  const broker = await Broker.start();
  const pump = await pumpOn(broker);
  const app = await App.start(plantEnv(broker));
  try {
    const tariq = await app.as("tariq");
    const room = await tariq.mutation(api.assets.register, { name: "Plant room", kind: "space", resource: "plant-room" });
    const asset = await tariq.mutation(api.assets.register, { name: "Feed pump", kind: "equipment", in: room, resource: "pump-1" });
    const drill = await tariq.mutation(api.assets.register, { name: "Drill", kind: "object", in: room });
    await tariq.mutation(api.maintenance.request, { asset, title: "Seal is weeping" });
    await assert.rejects(tariq.mutation(api.assets.register, { name: "Bit", kind: "object", in: drill }), { code: "INVALID_ARGUMENT" });

    const label = await tariq.mutation(api.assets.printLabel, { asset: room });
    const space = (await tariq.query(api.assets.scan, { scanned: `${app.url}/t/${label}` })).asset.id;
    const context = await eventually(async () => { const c = await tariq.action(api.spaces.context, { space }); return c.equipment[0]?.state.availability === "connected" && c; }, "the pump in the room");
    assert.deepEqual(context.assets.map((a) => a.name).sort(), ["Drill", "Feed pump"]);
    assert.deepEqual(context.openMaintenance.map((m) => m.title), ["Seal is weeping"]);
    assert.deepEqual(context.equipment.map((e) => [e.resource, e.state.properties.rpm.value]), [["pump-1", 1450]]);
    assert.deepEqual(context.equipment[0].capabilities.find((c) => c.name === "setSpeed"), { name: "setSpeed", description: "Set the pump's speed", effect: "actuation", agents: false });

    // The same context for an agent: it says what exists, and grants nothing.
    const agent = await app.agent("assistant");
    const seen = await agent.action(api.spaces.context, { space });
    assert.deepEqual([seen.equipment.length, seen.openMaintenance.length], [1, 0], "an assistant may not read maintenance");
    await assert.rejects((await app.as("vera")).action(api.spaces.context, { space }), { code: "FORBIDDEN" });
  } finally { await pump.stop(); await app.stop(); await broker.stop(); }
});
