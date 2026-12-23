/**
 * The facility with something to see in it, to look at in a browser: `node tests/demo.mjs [port]`. A pump that ran hot, a
 * change that was seen to happen, one nobody knows the outcome of, one refused, and one that waits. Sign in as Olga.
 */
import { App } from "./app.mjs";
import { Plant } from "./plant.mjs";
import { works } from "./works.mjs";

const plant = await Plant.start("mqtt");
const app = await App.start("appboundry", plant.bindings("app:acme-facility"), { FACILITY_VERIFY_SECONDS: "4" });
const stop = async () => { await app.stop(); await plant.stop(); process.exit(0); };
process.once("SIGINT", stop).once("SIGTERM", stop);
const w = await works(app), pump = plant.pumps["pump-1"];
await w.reads(1450);
const fire = await w.tariq.tell("assets:register", { name: "Fire pump", kind: "equipment", in: w.room });
await w.tariq.tell("assets:connect", { asset: fire, resource: "pump-2" });
await w.tariq.tell("assets:register", { name: "Ladder 4", kind: "object", in: w.room });
await w.tariq.tell("assets:register", { name: "Shaft seal", kind: "component", in: w.pump });
await w.tariq.tell("assets:change", { asset: w.pump, servicedBy: await w.tariq.tell("assets:addVendor", { name: "Pump Works" }), owner: "Water operations" });
await w.tariq.tell("assets:printLabel", { asset: w.pump });
await w.until("verified", (await w.setSpeed(1200)).operation);
await w.olga.do("operations:perform", { key: "the-drill-1", asset: fire, capability: "setSpeed", input: { rpm: 500 }, reason: "The drill." });
pump.answers = false; await w.setSpeed(1000); pump.answers = true;
pump.bearingC = 96; await pump.report(); await pump.alarm("BEARING_HOT");
await w.reads(1200).catch(() => {});
const evidence = (await w.history()).slice(0, 2).map((o) => o.id);
await w.tariq.tell("maintenance:request", { asset: w.pump, title: "Inspect the bearing", evidence });
const waits = await w.tariq.tell("operations:request", { key: "less-load", asset: w.pump, capability: "setSpeed", input: { rpm: 700 }, reason: "Take load off the hot bearing until it is looked at.", evidence });
console.log(JSON.stringify({ url: app.url, pump: w.pump, fire, waits: waits.operation }));
