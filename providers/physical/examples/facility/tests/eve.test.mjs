/**
 * What the principal EVE acts as may do here, asked of the deployed artifact with its real credential, past the connector
 * and past any model: whatever EVE is told or decides, this is where it ends. The whole way, with Org EVE and a model, is
 * org-agent's scripts/facility-live.mts.
 */
import { test } from "node:test";
import assert from "node:assert/strict";
import { Plant } from "./plant.mjs";
import { Production } from "./production.mjs";
import { QUICK, refusal, speak, works } from "./works.mjs";

test("EVE reads, interprets and asks; the application and the plant decide", async () => {
  const plant = await Plant.start("mqtt", { pumps: ["pump-1", "pump-2"] });
  let app;
  try {
    app = await Production.start(plant, "app:acme-facility", { settings: QUICK });
    const w = await works(app), eve = speak(app.client(app.componentToken)), pump = plant.pumps["pump-1"];
    await w.reads(1450);

    // It is told what was observed, with what that is worth, and may say what it makes of it, from what there is.
    const [seen] = await eve.ask("facility:history", { asset: w.pump, limit: 1 });
    const about = { asset: w.pump, kind: "assessment", summary: "It runs as it should.", onBehalfOf: "acct_riley" };
    await eve.tell("maintenance:interpret", { ...about, key: "i-1", evidence: [seen.id] });
    await assert.rejects(eve.tell("maintenance:interpret", { ...about, key: "i-2", evidence: ["made-up"] }), refusal("INVALID_ARGUMENT"));
    const d = await w.tariq.ask("facility:detail", { asset: w.pump });
    assert.deepEqual([d.interpretations.map((i) => [i.by, i.onBehalfOf]), d.observed.readings.rpm.value, d.desired], [[["component:eve", "acct_riley"]], 1450, []]);

    // It asks. Asking again with the same key is the same request; and none of the ways to have it done are open to it.
    const ask = { key: "eve-invocation-1", via: "eve-invocation-1", onBehalfOf: "acct_riley", asset: w.pump, capability: "setSpeed", input: { rpm: 700 }, reason: "Less load.", evidence: [seen.id] };
    const asked = await eve.tell("operations:request", ask);
    assert.deepEqual([asked.status, (await eve.tell("operations:request", ask)).operation], ["pending_approval", asked.operation]);
    for (const refused of [
      () => eve.do("operations:approve", { operation: asked.operation }),
      () => eve.do("operations:perform", { key: "eve-at-once", asset: w.pump, capability: "setSpeed", input: { rpm: 700 }, reason: "at once" }),
      () => eve.tell("operations:reject", { operation: asked.operation, why: "never mind" }),
      () => eve.tell("eve:allow", { person: "acct_grace", name: "Grace", may: ["request"] }),
      () => eve.tell("assets:connect", { asset: w.pump, resource: "pump-2" }),
      () => eve.tell("maintenance:closeIssue", { id: "any", why: "it is fine" }),
      () => eve.tell("observe:start"),
    ]) await assert.rejects(refused(), refusal("FORBIDDEN"));
    // What is internal is not there for anyone, by any name.
    for (const name of ["operations:authorize", "operations:answered", "plant:invoke"]) await assert.rejects(eve.tell(name, { operation: asked.operation }), /No query or mutation named/, name);
    assert.equal(pump.commands.length, 0);

    // For whom it asks is the facility's to say, and to take back.
    await assert.rejects(eve.ask("eve:admit", { person: "acct_riley", to: "request" }), refusal("FORBIDDEN"));
    await w.olga.tell("eve:allow", { person: "acct_riley", name: "Riley", may: ["read"] });
    await eve.ask("eve:admit", { person: "acct_riley", to: "read" });
    await assert.rejects(eve.ask("eve:admit", { person: "acct_riley", to: "request" }), refusal("FORBIDDEN"));

    // A person agrees, and it is done once; it stays EVE's request, for whom it was, that a person authorized.
    await w.olga.do("operations:approve", { operation: asked.operation });
    const { operation: o } = await w.until("verified", asked.operation);
    assert.deepEqual([o.requestedBy, o.onBehalfOf, o.via, o.authorizedBy, pump.commands.length], ["component:eve", "acct_riley", "eve-invocation-1", "olga", 1]);

    // The plant takes its permission back while EVE's next request waits. The person agrees; AuthBoundry does not.
    const next = await eve.tell("operations:request", { ...ask, key: "eve-invocation-2", via: "eve-invocation-2", input: { rpm: 500 } });
    await plant.host.authority.revoke("app:acme-facility", "pump-1/setSpeed");
    const refused = await w.olga.do("operations:approve", { operation: next.operation });
    assert.equal(refused.status, "refused");
    assert.match(refused.detail, /AuthBoundry decision \S+: delegation_revoked/);
    assert.equal(pump.commands.length, 1);
  } finally { await app?.stop(); await plant.stop(); }
});
