/**
 * An application on AppBoundry using the facility's equipment. The guest (examples/rounds) is WebAssembly that imports
 * nothing: the published AppBoundry host invokes `physical.*` for it over AppPort, under the binding its operator wrote.
 */
import { before, test } from "node:test";
import assert from "node:assert/strict";
import { execFile, spawn } from "node:child_process";
import { mkdtempSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { dirname, join, resolve } from "node:path";
import { fileURLToPath } from "node:url";
import { promisify } from "node:util";
import { createClient } from "@feltdb/feltkit/client";
import { freePort } from "../../../dist/test/support/broker.js";
import { App, eventually } from "./app.mjs";
import { Broker, plantEnv, pumpOn } from "./plant.mjs";

const here = dirname(fileURLToPath(import.meta.url));
const rounds = resolve(here, "../../rounds");
const appboundry = join(here, "../node_modules/@appport/appboundry/dist/bin.js");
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

test("a guest reads and operates a pump through its host, within what was granted, and once", async () => {
  const broker = await Broker.start();
  const pump = await pumpOn(broker);
  const app = await App.start(plantEnv(broker));
  const work = mkdtempSync(join(tmpdir(), "rounds-"));
  const guest = new Guest(work);
  try {
    const credential = await app.session("app:rounds", "service", "rounds");
    const at = (capability, more) => ({ capability, version: 1, provider: { applicationId: "facility", url: `${app.url}/appport` }, credential, insecureLoopback: true, ...more });
    const granted = { grant: { id: "facility-equipment" } };

    // Bound without a grant: the operator let it be seen, not done.
    let ines = await guest.up([at("physical.resources.state", granted), at("physical.actuate")]);
    const state = await eventually(async () => { const s = await ines.mutation(check, { resource: "pump-1", key: crypto.randomUUID() }); return s.availability === "connected" && s; }, "the pump");
    assert.equal(state.properties.rpm.value, 1450);
    assert.equal((await ines.mutation(slow, { resource: "pump-1", key: "ungranted" })).outcome, "refused");
    assert.equal(pump.commands.length, 0);
    await guest.down();

    ines = await guest.up([at("physical.resources.state", granted), at("physical.actuate", granted)]);
    const first = await ines.mutation(slow, { resource: "pump-1", key: "press-1" });
    assert.deepEqual([first.outcome, first.answer.value.status, first.answer.provider.applicationId, first.answer.receipt.capability.name], ["succeeded", "completed", "facility", "physical.actuate"]);
    assert.deepEqual([pump.rpm, pump.commands.length], [300, 1]);

    // The host is killed; the guest's records and what it already did are still there, and pressing again does nothing.
    await guest.down("SIGKILL");
    ines = await guest.up();
    assert.equal((await ines.mutation(slow, { resource: "pump-1", key: "press-1" })).outcome, "succeeded");
    assert.equal(pump.commands.length, 1);
    const kept = await ines.query(list);
    assert.ok(kept.checks.length >= 1);
    assert.deepEqual(kept.slowdowns.map((s) => [s.key, s.by, s.outcome]), [["ungranted", "ines", "refused"], ["press-1", "ines", "succeeded"]]);

    // A pump that does not answer: not known, on both sides, and still not repeated.
    pump.answers = false;
    assert.equal((await ines.mutation(slow, { resource: "pump-1", key: "press-2" })).outcome, "unknown");
    assert.equal((await ines.mutation(slow, { resource: "pump-1", key: "press-2" })).outcome, "unknown");
    assert.equal(pump.commands.length, 2);

    assert.ok(![guest.output, app.output, JSON.stringify(kept)].some((text) => text.includes(credential) || text.includes("pw-provider")), "no credential in either's output or in the guest's state");
  } finally { await guest.down(); rmSync(work, { recursive: true, force: true }); await pump.stop(); await app.stop(); await broker.stop(); }
});
