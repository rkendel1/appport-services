/**
 * A second application on the same equipment, with its own identity, its own grants and its own records: an inspector's
 * rounds (examples/rounds), a WebAssembly guest that imports nothing, on the published AppBoundry host. What it does is
 * seen by the facility as what it is: something the equipment was observed to do, that the facility did not ask for.
 */
import { before, test } from "node:test";
import assert from "node:assert/strict";
import { execFile, spawn } from "node:child_process";
import { mkdtempSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join, resolve } from "node:path";
import { promisify } from "node:util";
import { createClient } from "@feltdb/feltkit/client";
import { freePort } from "../../../dist/test/support/broker.js";
import { App, eventually, example } from "./app.mjs";
import { Plant } from "./plant.mjs";
import { QUICK, works } from "./works.mjs";

const rounds = resolve(example, "../rounds");
const appboundry = join(example, "node_modules/@appport/appboundry/dist/bin.js");
const [check, slow, list] = ["check", "slow", "list"].map((name) => ({ name: `rounds:${name}` }));

before(() => promisify(execFile)(process.execPath, [join(rounds, "node_modules/@feltdb/feltkit/bin/feltkit.js"), "build", "--target", "appboundry"], { cwd: rounds }));

class Guest {
  output = "";
  constructor(work) { this.work = work; }
  async up(bindings) {
    if (bindings) writeFileSync(join(this.work, "bindings.json"), JSON.stringify({ bindings }));
    this.port ??= await freePort();
    const child = this.child = spawn(process.execPath, [appboundry, "run", join(rounds, "rounds.app"), "--state", join(this.work, "state"), "--port", String(this.port), "--capabilities", join(this.work, "bindings.json")], { env: { ...process.env, NO_PROXY: "127.0.0.1,localhost", no_proxy: "127.0.0.1,localhost" }, stdio: ["ignore", "pipe", "pipe"] });
    for (const stream of [child.stdout, child.stderr]) stream.on("data", (chunk) => { this.output += chunk; });
    let token = null;
    const client = createClient({ url: `http://127.0.0.1:${this.port}`, session: "bearer", tokens: { get: () => token, set: (t) => { token = t; } } });
    await eventually(async () => { if (child.exitCode !== null) throw new Error(this.output); return client.signInAsDevUser("ines"); }, "AppBoundry", 30_000);
    return client;
  }
  async down(signal = "SIGTERM") { const { child } = this; if (child && child.exitCode === null && child.signalCode === null) await new Promise((done) => { child.once("exit", done); child.kill(signal); }); }
}

test("two applications, one pump: each within its own grants, and neither takes the other's doing for its own", async () => {
  const plant = await Plant.start("mqtt", { pumps: ["pump-1", "pump-2"] });
  const work = mkdtempSync(join(tmpdir(), "rounds-"));
  const guest = new Guest(work);
  let app;
  try {
    app = await App.start("appboundry", plant.bindings("app:acme-facility"), QUICK);
    const w = await works(app), pump = plant.pumps["pump-1"];
    await w.reads(1450);
    const ours = await w.setSpeed(900);
    await w.until("verified", ours.operation);

    const names = ["physical.resources.state", "physical.actuate"];
    const bindings = (more) => plant.bindings("app:acme-rounds", more).filter((b) => names.includes(b.capability));
    // Bound without a grant: the host's operator let it be seen, not done. Nothing is sent.
    let ines = await guest.up(bindings({ without: ["physical.actuate"] }));
    assert.equal((await ines.mutation(check, { resource: "pump-1", key: "look-1" })).properties.rpm.value, 900);
    assert.equal((await ines.mutation(slow, { resource: "pump-1", key: "ungranted" })).outcome, "refused");
    assert.equal(pump.commands.length, 1);
    await guest.down();

    ines = await guest.up(bindings());
    const first = await ines.mutation(slow, { resource: "pump-1", key: "press-1" });
    assert.deepEqual([first.outcome, first.answer.value.status, first.answer.receipt.principalId], ["succeeded", "completed", "app:acme-rounds"]);
    assert.deepEqual([pump.rpm, pump.commands.length], [300, 2]);
    // The plant's own grants are the end of it, whatever the host's operator wrote.
    assert.equal((await ines.mutation(slow, { resource: "pump-2", key: "press-fire" })).answer.error.code, "FORBIDDEN");

    // The facility sees the pump at 300, says it is not what was wanted, and claims no operation for it.
    await w.reads(300);
    const seen = await eventually(async () => { const d = await w.tariq.ask("facility:detail", { asset: w.pump }); return d.desired[0].outcome === "drifted" && d; }, "the facility to notice");
    assert.deepEqual([seen.desired[0].value, seen.observed.readings.rpm.value, seen.operations.length], [900, 300, 1]);

    // The guest's host is killed: what it did is still on its record, and pressing again does nothing.
    await guest.down("SIGKILL");
    ines = await guest.up();
    assert.equal((await ines.mutation(slow, { resource: "pump-1", key: "press-1" })).outcome, "succeeded");
    assert.equal(pump.commands.length, 2);
    pump.answers = false;
    assert.equal((await ines.mutation(slow, { resource: "pump-1", key: "press-2" })).outcome, "unknown");
    assert.equal((await ines.mutation(slow, { resource: "pump-1", key: "press-2" })).outcome, "unknown");
    assert.equal(pump.commands.length, 3);
    const kept = await ines.query(list);
    assert.deepEqual(kept.slowdowns.map((s) => [s.key, s.outcome]), [["ungranted", "refused"], ["press-1", "succeeded"], ["press-fire", "failed"], ["press-2", "unknown"]]);
    for (const secret of [plant.tokens["app:acme-rounds"], plant.tokens["app:acme-facility"], plant.login]) assert.ok(![guest.output, app.output, JSON.stringify(kept)].some((text) => text.includes(secret)), "no credential in either's output or in the guest's state");
  } finally { await guest.down(); rmSync(work, { recursive: true, force: true }); await app?.stop(); await plant.stop(); }
});
