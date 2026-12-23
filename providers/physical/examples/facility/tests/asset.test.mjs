/** Example 1: register an asset, label it, scan the label, see its history, ask for maintenance. Nothing is connected. */
import { test } from "node:test";
import assert from "node:assert/strict";
import jsQR from "jsqr";
import { PNG } from "pngjs";
import QRCode from "qrcode";
import { nfcIdentifier, tagUrl } from "@appport/physical/identity";
import { api } from "../feltkit/_generated/api.ts";
import { App } from "./app.mjs";
import { Broker, plantEnv } from "./plant.mjs";

test("a ladder: labelled, scanned, maintained; and the label says nothing on its own", async () => {
  const broker = await Broker.start();
  const app = await App.start(plantEnv(broker));
  try {
    const [tariq, vera] = [await app.as("tariq"), await app.as("vera")];
    const shed = await tariq.mutation(api.assets.register, { name: "Shed", kind: "space" });
    const ladder = await tariq.mutation(api.assets.register, { name: "Ladder 4", kind: "object", in: shed });

    // Printed and read back: a real QR image through a real decoder.
    const printed = await QRCode.toBuffer(tagUrl(`${app.url}/t/`, await tariq.mutation(api.assets.printLabel, { asset: ladder })));
    const image = PNG.sync.read(printed);
    const scanned = jsQR(new Uint8ClampedArray(image.data), image.width, image.height).data;
    assert.ok(!scanned.includes(ladder) && !/ladder/i.test(scanned), "the label names nothing");

    await tariq.mutation(api.maintenance.request, { asset: ladder, title: "Third rung is loose" });
    const seen = await tariq.query(api.assets.scan, { scanned });
    assert.deepEqual([seen.asset.name, seen.space, seen.history.map((h) => [h.title, h.status, h.requestedBy])], ["Ladder 4", "Shed", [["Third rung is loose", "open", "tariq"]]]);
    await tariq.mutation(api.maintenance.finish, { id: seen.history[0].id });

    // The same label in other hands.
    assert.deepEqual(await vera.query(api.assets.scan, { scanned }).then((r) => [r.asset.name, r.history]), ["Ladder 4", null]);
    await assert.rejects(vera.mutation(api.maintenance.request, { asset: ladder, title: "Paint it" }), { code: "FORBIDDEN" });
    await assert.rejects(vera.mutation(api.assets.printLabel, { asset: ladder }), { code: "FORBIDDEN" });
    const stranger = await app.as("vera"); await stranger.signOut();
    await assert.rejects(stranger.query(api.assets.scan, { scanned }), { code: "UNAUTHORIZED" });

    // An NFC tag already on it, whichever way the reader writes its serial number.
    await tariq.mutation(api.assets.attachTag, { asset: ladder, scanned: nfcIdentifier("04:A2:2B:1A:5F:61:80").key });
    assert.equal((await tariq.query(api.assets.scan, { scanned: "nfc:04a22b1a5f6180" })).asset.id, ladder);
    await assert.rejects(tariq.mutation(api.assets.attachTag, { asset: shed, scanned: "nfc:04A22B1A5F6180" }), { code: "CONFLICT" });
    assert.equal(await tariq.query(api.assets.scan, { scanned: `${app.url}/t/${"A".repeat(32)}` }), null, "a made-up label");

    // The application's records, not a cache: they outlive a process that was killed.
    await app.down("SIGKILL");
    await app.up();
    const later = await (await app.as("tariq")).query(api.assets.scan, { scanned });
    assert.deepEqual(later.history.map((h) => [h.status, h.doneBy]), [["done", "tariq"]]);
  } finally { await app.stop(); await broker.stop(); }
});
