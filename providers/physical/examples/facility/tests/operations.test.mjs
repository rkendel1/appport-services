/** Asking for something, agreeing to it, and finding out what came of it: over MQTT and over HTTP, on FeltKit and as an AppBoundry guest. */
import { test } from "node:test";
import assert from "node:assert/strict";
import { App } from "./app.mjs";
import { Plant } from "./plant.mjs";
import { QUICK, refusal, works } from "./works.mjs";

for (const [host, protocol] of [["feltkit", "mqtt"], ["appboundry", "mqtt"], ["feltkit", "http"], ["appboundry", "http"]]) {
  test(`${host} over ${protocol}: what is asked is agreed to, done once, and known from what is seen afterwards`, { concurrency: false }, async () => {
    const plant = await Plant.start(protocol);
    let app;
    try {
      app = await App.start(host, plant.bindings("app:acme-facility"), QUICK);
      const w = await works(app);
      const pump = plant.pumps["pump-1"];
      await w.reads(1450);

      // Nobody else's, and what the application is not granted it cannot do, though it sees it.
      assert.deepEqual((await w.tariq.ask("facility:overview")).unassigned.map((r) => r.resource), ["pump-2"]);
      const fire = await w.tariq.tell("assets:register", { name: "Fire pump", kind: "equipment", in: w.room });
      await w.tariq.tell("assets:connect", { asset: fire, resource: "pump-2" });
      const denied = await w.olga.do("operations:perform", { key: "fire-pump-1", asset: fire, capability: "setSpeed", input: { rpm: 100 }, reason: "it is not granted" });
      assert.equal(denied.status, "refused");
      assert.match(denied.detail, /AuthBoundry decision plant-decision-\S+: delegation_missing/);
      assert.equal(plant.pumps["pump-2"].commands.length, 0);
      const said = (await plant.host.authority.evidence());
      assert.ok(JSON.stringify(said).includes(/plant-decision-[\w-]+/.exec(denied.detail)[0]), "the refusal is on AuthBoundry's own record");

      // A technician asks. Only someone who may perform it can agree, and what they agree to is what was asked.
      const asked = await w.tariq.tell("operations:request", { key: "tariq-asks-1", asset: w.pump, capability: "setSpeed", input: { rpm: 900 }, reason: "it is loud", evidence: [(await w.history())[0].id] });
      assert.equal(asked.status, "pending_approval");
      await assert.rejects(w.tariq.do("operations:approve", { operation: asked.operation }), refusal("FORBIDDEN"));
      await assert.rejects(w.tariq.tell("operations:request", { key: "tariq-asks-2", asset: w.pump, capability: "setSpeed", input: { rpm: 9000 }, reason: "too fast" }), refusal("INVALID_ARGUMENT"));
      assert.equal(pump.commands.length, 0);
      const done = await w.olga.do("operations:approve", { operation: asked.operation, comment: "yes, slower" });
      assert.ok(["executed", "verified"].includes(done.status), done.status);
      const known = await w.until("verified", asked.operation);
      // The pump's word and the sight of it race each other; both are on record in the order they came.
      assert.deepEqual(known.steps.map((s) => s.step).slice(0, 4), ["requested", "validated", "authorized", "dispatched"]);
      assert.deepEqual(known.steps.map((s) => s.step).slice(4).sort(), ["executed", "verified"]);
      assert.deepEqual([known.operation.requestedBy, known.operation.authorizedBy, known.operation.receipt.authorizer, known.operation.receipt.principalId], ["tariq", "olga", "authboundry", "app:acme-facility"]);
      // The command the pump got is the one on record, and what verified it was seen after it was sent.
      assert.equal(pump.commands[0].id, known.operation.invocation);
      assert.equal(known.verifiedBy.data.properties.rpm, 900);
      assert.ok(known.verifiedBy.at >= known.operation.dispatchedAt);
      assert.equal(known.verifiedBy.provenance.protocol, protocol);
      assert.equal(known.evidence.length, 1);
      await assert.rejects(w.olga.do("operations:approve", { operation: asked.operation }), refusal("FAILED_PRECONDITION"));

      // Pressed twice is asked once.
      const press = { key: "pressed-twice", asset: w.pump, capability: "setSpeed", input: { rpm: 1000 }, reason: "impatient" };
      const [a, b] = [await w.olga.do("operations:perform", press), await w.olga.do("operations:perform", press)];
      assert.equal(a.operation, b.operation);
      await w.until("verified", a.operation);
      assert.equal(pump.commands.length, 2);

      // What is wanted is kept apart from what is seen: when they part, it says so and wants it still.
      pump.rpm = 1200; await pump.report?.();
      await w.reads(1200);
      const { desired, issues } = await w.tariq.ask("facility:detail", { asset: w.pump });
      assert.deepEqual(desired.map((d) => [d.property, d.value, d.outcome]), [["rpm", 1000, "drifted"]]);
      assert.deepEqual(issues.map((i) => i.kind), ["drift:rpm"]);
      for (const text of [app.output, plant.log.join("\n")]) for (const secret of [plant.login, plant.tokens["app:acme-facility"]]) assert.ok(!text.includes(secret));
    } finally { await app?.stop(); await plant.stop(); }
  });
}
