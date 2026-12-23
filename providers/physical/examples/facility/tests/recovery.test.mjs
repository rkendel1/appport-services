/**
 * What the application can still say when something breaks. Three things must hold in each: nothing is done twice, nothing
 * that was stored is lost, and what is not known is not called done. A real broker, the plant's host, and processes that
 * are killed.
 */
import { describe, test } from "node:test";
import assert from "node:assert/strict";
import { App, eventually } from "./app.mjs";
import { between, Plant } from "./plant.mjs";
import { QUICK, refusal, works } from "./works.mjs";

async function running({ host = "feltkit", through } = {}, run) {
  const plant = await Plant.start("mqtt", { pumps: ["pump-1"] });
  const proxy = through ? await between(plant, through) : null;
  let app;
  try {
    app = await App.start(host, plant.bindings("app:acme-facility", proxy ? { url: proxy.url } : {}), QUICK);
    const w = await works(app);
    await w.reads(1450);
    await run({ plant, app, w, pump: plant.pumps["pump-1"] });
  } catch (error) { error.message += `\n${app?.output.slice(-1200) ?? ""}\n${plant.log.slice(-6).join("\n")}`; throw error; }
  finally { await app?.stop(); await proxy?.close(); await plant.stop(); }
}

describe("recovery", { concurrency: 3 }, () => {
  test("a device that acts and never says so: unknown at first, then seen to have done it", () => running({}, async ({ w, pump }) => {
    pump.answers = false;
    const asked = await w.setSpeed(800);
    assert.ok(["unknown", "verified"].includes(asked.status), asked.status);
    const known = await w.until("verified", asked.operation);
    assert.match(known.operation.detail, /never said it did/);
    assert.equal(pump.commands.length, 1);
  }));

  test("a device that neither answers nor moves stays unknown, and is not asked again until someone says they know that", () => running({}, async ({ w, pump }) => {
    Object.assign(pump, { answers: false, stuck: true });
    const lost = await w.setSpeed(800);
    assert.equal(lost.status, "unknown");
    await eventually(async () => (await w.read(lost.operation)).operation.endedAt, "it to be given up on");
    assert.equal((await w.tariq.ask("facility:detail", { asset: w.pump })).desired[0].outcome, "unresolved");
    Object.assign(pump, { answers: true, stuck: false });
    await assert.rejects(w.setSpeed(850), refusal("CONFLICT"));
    assert.equal(pump.commands.length, 1);
    const again = await w.setSpeed(850, { despite: lost.operation });
    await w.until("verified", again.operation);
    assert.equal(pump.commands.length, 2);
    assert.deepEqual((await w.read(lost.operation)).operation.status, "unknown", "and the first one is still what it is");
  }));

  test("a device that says it did, and did not", () => running({}, async ({ w, pump }) => {
    pump.stuck = true;
    const asked = await w.setSpeed(700);
    assert.equal(asked.status, "executed");
    const known = await w.until("not_achieved", asked.operation);
    assert.match(known.operation.detail, /rpm was to be 700 and is 1450/);
    const d = await w.tariq.ask("facility:detail", { asset: w.pump });
    assert.deepEqual([d.desired[0].outcome, d.observed.readings.rpm.value, d.issues[0].kind], ["missed", 1450, "not_achieved:setSpeed"]);
    assert.equal(d.issues[0].evidence.length, 1);
  }));

  test("a device cut off while it was acting, and back as something else", () => running({}, async ({ w, pump }) => {
    pump.answers = false; pump.stuck = true;
    const asking = w.setSpeed(600);
    await eventually(() => pump.commands.length, "the command");
    await pump.cut();
    const asked = await asking;
    assert.equal(asked.status, "unknown");
    const gone = await w.reads(1450, "unknown");
    assert.equal(gone.availability, "disconnected");
    assert.match(gone.why, /disconnected since/);
    Object.assign(pump, { answers: true, stuck: false, rpm: 0 });
    await pump.on();
    await w.reads(0);
    const history = await w.history();
    assert.deepEqual(history.filter((o) => o.type === "availability.changed").map((o) => o.data.to).slice(0, 2), ["connected", "disconnected"]);
    // As the plant said it, not as this application had it.
    assert.ok(history.every((o) => o.type !== "availability.changed" || o.data.from !== o.data.to));
    assert.equal((await w.read(asked.operation)).operation.status, "unknown");
    assert.equal(pump.commands.length, 1);
  }));

  test("the broker stops and starts: unknown while it is down, and nothing it carried is done again", () => running({}, async ({ plant, w, pump }) => {
    await w.until("verified", (await w.setSpeed(1000)).operation);
    await plant.broker.down();
    // The broker's last word is that the pump is gone; that the plant cannot know is what holds after it.
    const gone = await eventually(async () => { const o = await w.observed(); return o.availability === "unavailable" && o; }, "the plant to say it cannot tell", 25_000);
    assert.deepEqual([gone.standing, gone.readings.rpm.value], ["unknown", 1000]);
    const refused = await w.setSpeed(900);
    assert.equal(refused.status, "failed");
    assert.match(refused.detail, /Nothing was done: pump-1: the connection to it is down/);
    pump.rpm = 1111;
    await plant.broker.up();
    await w.reads(1111);
    assert.equal(pump.commands.length, 1);
  }));

  test("the plant's host stops: what changed meanwhile is made up for, and marked so", () => running({}, async ({ plant, w, pump }) => {
    const before = (await w.history()).length;
    await plant.down();
    const gone = await w.reads(1450, "unknown");
    assert.match(gone.why, /not heard from the plant/);
    const asked = await w.setSpeed(900);
    assert.notEqual(asked.status, "executed");
    pump.rpm = 1300; await pump.report();
    await plant.up();
    await w.reads(1300);
    const after = await w.history();
    assert.ok(after.length > before);
    assert.ok(after.some((o) => o.source === "reconciled" && o.data.properties?.rpm === 1300 && o.provenance.reconciled), "it was read, not handed over");
    assert.equal(pump.commands.length, 0);
  }));

  test("the application is killed again and again while things happen: each is on record, once", () => running({}, async ({ app, w, pump }) => {
    const raised = [];
    for (let round = 0; round < 3; round++) {
      for (let i = 0; i < 8; i++) { const alarmId = `r${round}-${i}`; raised.push(alarmId); await pump.alarm("LOW_FLOW", { alarmId }); if (i === 4) await app.down("SIGKILL"); }
      await app.up();
    }
    const { observer, tariq } = await reopened(app);
    let seen;
    // Its job is taken up again by itself when its lease ends; whoever starts it sooner does no harm.
    await eventually(async () => { await observer.mutation({ name: "observe:start" }, {}); seen = (await tariq.query({ name: "facility:history" }, { asset: w.pump, type: "alarm.raised", limit: 200 })).map((o) => o.data.alarmId); return raised.every((id) => seen.includes(id)); }, () => `every alarm; missing ${raised.filter((id) => !seen.includes(id))}`, 25_000);
    assert.deepEqual([...seen].sort(), [...raised].sort());
  }));

  test("the application is killed after sending and before hearing: not sent again, and what came of it is found out", () => running({}, async ({ app, w, pump }) => {
    pump.answers = false;
    const asking = w.setSpeed(500).catch(() => null);
    await eventually(() => pump.commands.length, "the command");
    await app.down("SIGKILL");
    await asking;
    await app.up();
    const { observer, tariq } = await reopened(app);
    const read = async () => (await tariq.query({ name: "facility:detail" }, { asset: w.pump })).operations[0];
    const known = await eventually(async () => { await observer.mutation({ name: "observe:start" }, {}); const o = await read(); return o.status === "verified" && o; }, "its outcome", 25_000);
    assert.equal(known.invocation, pump.commands[0].id, "known by the id worked out before it was sent");
    assert.equal(pump.commands.length, 1);
  }));

  test("an authority taken back while a request waited is refused when it is agreed to", () => running({}, async ({ plant, w, pump }) => {
    const asked = await w.tariq.tell("operations:request", { key: "waits-too-long", asset: w.pump, capability: "setSpeed", input: { rpm: 900 }, reason: "slower" });
    assert.equal(await plant.host.authority.revoke("app:acme-facility", "pump-1/setSpeed"), 1);
    const done = await w.olga.do("operations:approve", { operation: asked.operation });
    assert.equal(done.status, "refused");
    assert.match(done.detail, /delegation_revoked/);
    assert.equal(pump.commands.length, 0);
    assert.deepEqual((await w.read(asked.operation)).steps.map((s) => s.step), ["requested", "validated", "authorized", "dispatched", "refused"]);
  }));

  test("events lost on the way, handed over twice, and out of order", async () => {
    const kept = [];
    let mode = "normal", lost = 0, repeated = 0;
    await running({
      through: (asked, answer) => {
        if (asked.capability.name !== "physical.events.read" || !answer.ok) return answer;
        const { events } = answer.output;
        kept.push(...structuredClone(events));
        if (mode === "lose" && events.length) { lost++; return null; }
        if (mode === "repeat") { repeated += kept.length; return { ...answer, output: { ...answer.output, events: [...kept].reverse() } }; }
        return answer;
      },
    }, async ({ w, pump }) => {
      mode = "lose";
      await pump.alarm("LOW_FLOW", { alarmId: "lost-1" });
      await eventually(() => lost > 0, "an answer to be lost");
      mode = "normal";
      await eventually(async () => (await w.history({ type: "alarm.raised" })).length === 1, "it to be handed over again");
      await w.until("verified", (await w.setSpeed(900)).operation);
      await w.until("verified", (await w.setSpeed(1000)).operation);
      const before = await w.history();
      mode = "repeat";
      await eventually(() => repeated > 5, "old events again, backwards");
      await pump.alarm("LOW_FLOW", { alarmId: "new-1", at: new Date(Date.now() - 60_000) });
      await eventually(async () => (await w.history({ type: "alarm.raised" })).length === 2, "the new one");
      mode = "normal";
      const after = await w.history();
      const ids = after.map((o) => o.eventId);
      assert.equal(new Set(ids).size, ids.length);
      for (const o of before) assert.ok(ids.includes(o.eventId));
      assert.equal((await w.observed()).readings.rpm.value, 1000, "an older reading does not replace a newer one");
      const late = after.find((o) => o.data.alarmId === "new-1");
      assert.ok(after.indexOf(late) > 0 && late.recordedAt > late.at, "it is where it happened in the history, with when it got here");
    });
  });
});

async function reopened(app) { return { observer: await app.as("observer"), tariq: await app.as("tariq") }; }
