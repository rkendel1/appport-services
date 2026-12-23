/** Two organizations' facilities, each deployed as AppBoundry runs one, on one plant. */
import { test } from "node:test";
import assert from "node:assert/strict";
import { readdirSync, readFileSync, statSync } from "node:fs";
import { join } from "node:path";
import { artifact, eventually } from "./app.mjs";
import { Plant } from "./plant.mjs";
import { Production } from "./production.mjs";
import { QUICK, refusal, speak, works } from "./works.mjs";

const files = (dir) => readdirSync(dir, { withFileTypes: true }).flatMap((e) => (e.isDirectory() ? files(join(dir, e.name)) : [join(dir, e.name)]));

test("deployed: two facilities on one plant, each knowing and moving only its own, through a crash", async () => {
  const plant = await Plant.start("mqtt", { pumps: ["pump-1", "pump-9"] });
  const apps = [];
  try {
    apps.push(...await Promise.all(["app:acme-facility", "app:globex-facility"].map((a) => Production.start(plant, a, { settings: QUICK }))));
    const [acme, globex] = apps;
    const [a, g] = await Promise.all([works(acme, "pump-1"), works(globex, "pump-9")]);
    await Promise.all([a.reads(1450), g.reads(1450)]);

    // Neither is told that the other's equipment exists.
    for (const [app, w, theirs] of [[acme, a, "pump-9"], [globex, g, "pump-1"]]) {
      assert.ok(!JSON.stringify(await w.tariq.ask("facility:overview")).includes(theirs));
      await assert.rejects(w.tariq.tell("assets:connect", { asset: w.pump, resource: theirs }), refusal("NOT_FOUND"));
      assert.match(app.output, /Environment\s+production/);
      assert.match(app.output, /network none; filesystem none/);
    }
    // No development sign-in, no one without a session, and one facility's session is nothing in the other.
    await assert.rejects(acme.client(null).signInAsDevUser("olga"));
    await assert.rejects(acme.client(null).query({ name: "facility:overview" }, {}), refusal("UNAUTHORIZED"));
    await assert.rejects(globex.client(acme.sessions.olga).query({ name: "facility:overview" }, {}), refusal("UNAUTHORIZED"));
    // The plant itself refuses one application's credential for the other's pump, whatever it sends.
    const asked = await fetch(`${acme.plantFront.url}/appport`, { method: "POST", headers: { "content-type": "application/json", authorization: `Bearer ${plant.tokens["app:acme-facility"]}` }, body: JSON.stringify({ protocol: "appport/1", type: "request", requestId: "req_theirs_1", idempotencyKey: "theirs-1", capability: { name: "physical.actuate", version: 1 }, input: { resource: "pump-9", capability: "setSpeed", input: { rpm: 1 } } }) });
    assert.equal((await asked.json()).error.code, "FORBIDDEN");

    const mine = await a.setSpeed(900);
    await a.until("verified", mine.operation);
    assert.deepEqual([plant.pumps["pump-1"].rpm, plant.pumps["pump-9"].rpm, plant.pumps["pump-9"].commands.length], [900, 1450, 0]);
    await assert.rejects(g.read(mine.operation), refusal("NOT_FOUND"));

    // Killed while a request waits. What was known is known again, the request still waits, and it is done once.
    const waits = await a.tariq.tell("operations:request", { key: "asked-before-crash", asset: a.pump, capability: "setSpeed", input: { rpm: 800 }, reason: "quieter" });
    const before = await a.history();
    await acme.down("SIGKILL");
    plant.pumps["pump-1"].rpm = 950; await plant.pumps["pump-1"].report();
    await acme.up();
    const { olga, tariq, observer } = Object.fromEntries(await Promise.all(["olga", "tariq", "observer"].map(async (u) => [u, speak(await acme.as(u))])));
    await eventually(async () => { await observer.tell("observe:start"); const o = (await tariq.ask("facility:detail", { asset: a.pump })).observed; return o.standing === "current" && o.readings.rpm.value === 950; }, "what changed meanwhile", 40_000);
    const after = (await tariq.ask("facility:history", { asset: a.pump, limit: 200 })).map((o) => o.id);
    for (const o of before) assert.ok(after.includes(o.id));
    assert.deepEqual((await tariq.ask("facility:waiting")).map((o) => o.id), [waits.operation]);
    await olga.do("operations:approve", { operation: waits.operation });
    await a.until("verified", waits.operation);
    assert.equal(plant.pumps["pump-1"].commands.length, 2);

    // Nothing that opens anything is in what they say or in what the guest keeps.
    for (const [i, app] of apps.entries()) {
      const secrets = [plant.login, plant.login.split(":")[1], plant.tokens[["app:acme-facility", "app:globex-facility"][i]], ...Object.values(app.sessions), app.componentToken];
      const kept = files(app.state).filter((f) => statSync(f).size < 50e6).map((f) => [f, readFileSync(f, "latin1")]);
      assert.ok(kept.length > 0);
      for (const secret of secrets) { assert.ok(!app.output.includes(secret)); for (const [f, text] of kept) assert.ok(!text.includes(secret), `${f} holds a credential`); }
      assert.ok(!kept.some(([, text]) => text.includes(plant.devices)), "nor where the broker is");
    }
  } finally { await Promise.all(apps.map((app) => app.stop())); await plant.stop(); }
});

test("deployed: the guest imports nothing, so it has no network but its host's", async () => {
  const module = join(await artifact(), "module.wasm");
  assert.deepEqual(WebAssembly.Module.imports(await WebAssembly.compile(readFileSync(module))), [], "the guest can call nothing outside itself");
});
