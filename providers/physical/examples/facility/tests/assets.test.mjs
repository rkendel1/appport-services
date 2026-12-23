/** What a facility is made of, over its life: registered, labelled, moved, serviced, its controller replaced, retired. */
import { test } from "node:test";
import assert from "node:assert/strict";
import jsQR from "jsqr";
import { PNG } from "pngjs";
import QRCode from "qrcode";
import { nfcIdentifier, tagUrl } from "@appport/physical/identity";
import { App } from "./app.mjs";
import { Plant } from "./plant.mjs";
import { QUICK, refusal, speak, works } from "./works.mjs";

/** Printed and read back: a real QR image through a real decoder. */
async function printed(url) {
  const image = PNG.sync.read(await QRCode.toBuffer(url));
  return jsQR(new Uint8ClampedArray(image.data), image.width, image.height).data;
}

for (const host of ["feltkit", "appboundry"]) test(`${host}: an asset outlives its label, its place and its controller, and none of them lets anyone do anything`, async () => {
  const plant = await Plant.start("mqtt", { pumps: ["pump-1", "pump-2"] });
  let app;
  try {
    app = await App.start(host, plant.bindings("app:acme-facility"), QUICK);
    const w = await works(app), { tariq, olga } = w, vera = speak(await app.as("vera"));
    await w.reads(1450);

    // Facility, room, equipment, component: each in what it can be in, and a provider who looks after it.
    const maker = await tariq.tell("assets:addVendor", { name: "Pump Works", contact: "service@pumpworks.test" });
    const seal = await tariq.tell("assets:register", { name: "Shaft seal", kind: "component", in: w.pump, servicedBy: maker });
    await tariq.tell("assets:change", { asset: w.pump, servicedBy: maker, owner: "water-operations" });
    await assert.rejects(tariq.tell("assets:register", { name: "Annex", kind: "room", in: w.pump }), refusal("INVALID_ARGUMENT"));
    await assert.rejects(tariq.tell("assets:change", { asset: w.room, in: w.room }), refusal("INVALID_ARGUMENT"));
    let d = await tariq.ask("facility:detail", { asset: w.pump });
    assert.deepEqual([d.place.map((p) => p.name), d.parts.map((p) => p.name), d.servicedBy.name, d.asset.owner, d.resource], [["Waterworks", "Plant room"], ["Shaft seal"], "Pump Works", "water-operations", "pump-1"]);

    // The label leads to the asset for whoever scans it. It names nothing, and opens nothing.
    const scanned = await printed(tagUrl(`${app.url}/t/`, await tariq.tell("assets:printLabel", { asset: w.pump })));
    for (const said of [w.pump, "pump", "acme"]) assert.ok(!scanned.toLowerCase().includes(said.toLowerCase()), "the label names nothing");
    assert.equal((await fetch(scanned)).status, 200, "a phone's camera opens the application there");
    assert.deepEqual(Object.keys(await vera.ask("assets:scan", { scanned })).sort(), ["asset", "place"]);
    await assert.rejects(speak(app.client()).ask("assets:scan", { scanned }), refusal("UNAUTHORIZED"));
    await assert.rejects(vera.ask("facility:detail", { asset: w.pump }), refusal("FORBIDDEN"));
    await assert.rejects(vera.do("operations:perform", { key: "vera-scanned", asset: w.pump, capability: "setSpeed", input: { rpm: 1 }, reason: "I scanned it" }), refusal("FORBIDDEN"));
    assert.equal(await vera.ask("assets:scan", { scanned: `${app.url}/t/${"A".repeat(32)}` }), null, "a made-up label");
    // An NFC tag already on it, however the reader writes its serial number; and one tag is on one thing.
    await tariq.tell("assets:attachTag", { asset: w.pump, scanned: nfcIdentifier("04:A2:2B:1A:5F:61:80").key });
    assert.equal((await tariq.ask("assets:scan", { scanned: "nfc:04a22b1a5f6180" })).asset.id, w.pump);
    await assert.rejects(tariq.tell("assets:attachTag", { asset: seal, scanned: "nfc:04A22B1A5F6180" }), refusal("CONFLICT"));

    // Something is asked of it, and then its controller is replaced: the request was for the machine as it was.
    const waits = await tariq.tell("operations:request", { key: "before-the-swap", asset: w.pump, capability: "setSpeed", input: { rpm: 700 }, reason: "it is loud" });
    const before = await w.history();
    await tariq.tell("assets:connect", { asset: w.pump, resource: "pump-2" });
    await assert.rejects(olga.do("operations:approve", { operation: waits.operation }), refusal("FAILED_PRECONDITION"));
    assert.equal(plant.pumps["pump-1"].commands.length + plant.pumps["pump-2"].commands.length, 0);
    const spare = await tariq.tell("assets:register", { name: "Spare pump", kind: "equipment", in: w.room });
    await assert.rejects(tariq.tell("assets:connect", { asset: spare, resource: "pump-2" }), refusal("CONFLICT"));
    await tariq.tell("assets:connect", { asset: spare, resource: "pump-1" });
    plant.pumps["pump-1"].rpm = 1111; plant.pumps["pump-2"].rpm = 2222;
    await w.reads(2222);
    const after = await w.history();
    for (const o of before) assert.ok(after.some((x) => x.id === o.id), "what the pump did with its old controller is still its history");
    assert.deepEqual([...new Set(after.map((o) => o.resource))].sort(), ["pump-1", "pump-2"]);
    assert.ok(!(await tariq.ask("facility:history", { asset: spare })).some((o) => before.some((b) => b.id === o.id)), "and not the spare's");
    assert.equal((await tariq.ask("assets:scan", { scanned })).asset.id, w.pump, "the label is on the machine, not on its controller");

    // Moved, taken out of service, retired. It can be found and read; it can be asked for nothing.
    const annex = await tariq.tell("assets:register", { name: "Annex", kind: "room", in: w.facility });
    await tariq.tell("assets:change", { asset: w.pump, in: annex, lifecycle: "out_of_service" });
    await assert.rejects(w.setSpeed(500), refusal("FAILED_PRECONDITION"));
    await tariq.tell("assets:change", { asset: w.pump, lifecycle: "retired" });
    await assert.rejects(tariq.tell("assets:connect", { asset: w.pump, resource: "pump-2" }), refusal("FAILED_PRECONDITION"));
    assert.equal(await tariq.ask("assets:scan", { scanned }), null, "its label is free, and leads nowhere until it is on something");
    await tariq.tell("assets:attachTag", { asset: spare, scanned });
    assert.equal((await tariq.ask("assets:scan", { scanned })).asset.name, "Spare pump");

    // All of it is on record, and is still there when the process was killed.
    await app.down("SIGKILL"); await app.up();
    const again = speak(await app.as("tariq")), life = await again.ask("assets:life", { asset: w.pump });
    // Changes made in one call share an instant, so what is on record is compared, not the order within it.
    const count = {}; for (const c of life.changes) count[c.what] = (count[c.what] ?? 0) + 1;
    assert.deepEqual(count, { registered: 1, servicedBy: 1, owner: 1, resource: 4, label: 4, in: 1, lifecycle: 2 });
    assert.ok(life.changes.every((c) => c.by === "tariq" && c.at));
    assert.ok(life.identities.every((i) => i.until && i.endedBy === "tariq"));
    d = await again.ask("facility:detail", { asset: w.pump });
    assert.deepEqual([d.asset.lifecycle, d.resource, d.place.map((p) => p.name)], ["retired", null, ["Waterworks", "Annex"]]);
  } finally { await app?.stop(); await plant.stop(); }
});
