/**
 * What happens when things go wrong, or twice: through the real flows, broker, provider and database, with the simulated
 * station. The assistant is given a model that is not there, so these do not depend on one.
 */
import assert from "node:assert/strict";
import { randomUUID } from "node:crypto";
import { readFileSync } from "node:fs";
import { join } from "node:path";
import { before, after, beforeEach, test } from "node:test";
import { mcpClient } from "./activepieces/mcp.mjs";
import { answerOf, floorUnderTest, until } from "./test-support.mjs";

const PATIENCE = 12;
const closing = [];
let floor, client, request;
before(async () => {
  floor = await floorUnderTest({ after: (close) => closing.push(close) }, { model: { url: "http://127.0.0.1:9/v1", name: "none" }, patienceSeconds: PATIENCE });
  client = await mcpClient(floor.flowEngine, "test");
  const { tools } = await client.listTools();
  const { name } = tools.find((tool) => tool.name.startsWith("request_routing"));
  request = async (code, lane) => answerOf(await client.callTool({ name, arguments: { package: code, lane, reason: "Test" } }, undefined, { timeout: 90_000 })).value;
});
after(async () => { await client?.close(); for (const close of closing) await close(); });
beforeEach(() => { floor.station.fault({}); floor.acted.length = 0; });

const place = async (code) => { floor.station.place({ package: code }); await floor.settled(code, "at_intake", 30); };
const operations = async (outcome) => (await floor.events("floor.operation.recorded")).filter((event) => event.payload.operation === "station1.gate.route@1" && event.payload.outcome === outcome);

test("the same event delivered again, and a delivery nobody signed, start nothing", async () => {
  await place("PKG-1001");
  const [arrived] = (await floor.events("station1.package.arrived")).slice(-1);
  floor.station.repeat({ package: "PKG-1001", eventId: arrived.payload.data.eventId });
  const endpoint = JSON.parse(readFileSync(join(floor.floor.dir, "endpoints.json"), "utf8")).find((e) => e.events.includes("station1.package.arrived"));
  const forged = JSON.stringify({ id: "dlv_1", eventId: randomUUID(), type: "station1.package.arrived", timestamp: new Date().toISOString(), data: { data: { package: "PKG-1005" } } });
  await fetch(endpoint.url, { method: "POST", headers: { "content-type": "application/json", "x-appport-timestamp": new Date().toISOString(), "x-appport-signature-v2": "0".repeat(64) }, body: forged });
  await new Promise((resolve) => setTimeout(resolve, 6000));
  assert.deepEqual((await floor.history("PKG-1001")).filter((line) => line.startsWith("arrived")).length, 1);
  assert.equal(await floor.status("PKG-1005"), "expected");
});

test("without an assistant no package is left waiting: the policy decides, and where there is a note a person is asked", async () => {
  await floor.settled("PKG-1001", "shipped", PATIENCE + 40);
  const decision = await floor.decision("PKG-1001");
  assert.equal(decision.requested_by, "rule");
  assert.equal(decision.outcome, "succeeded");
  await place("PKG-1002");
  await floor.settled("PKG-1002", "waiting_for_approval", PATIENCE + 40);
  assert.match((await floor.decision("PKG-1002")).proposal.reason, /read the note: Customer wrote/);
  assert.deepEqual(floor.acted, [{ code: "PKG-1001", lane: "ship" }]);
});

async function decide(code, approve) {
  await place(code);
  assert.equal((await request(code, "ship")).verdict, "approval");
  await floor.settled(code, "waiting_for_approval", 30);
  assert.deepEqual(floor.acted, []);
  const { id } = await floor.decision(code);
  const answer = await fetch(`${floor.board.url}/answer`, { method: "POST", headers: { "content-type": "application/json" }, body: JSON.stringify({ decision: id, approve }) });
  assert.equal(answer.status, 200);
}
const lens = async () => (await floor.rows("select o.status, s.on_hand from fulfillment.orders o, fulfillment.products s where o.id = 'SO-503' and s.sku = 'LENS-85'"))[0];

test("a person says no: the package goes to inspection, and nothing is shipped", async () => {
  await decide("PKG-1003", false);
  await floor.settled("PKG-1003", "in_inspection", 40);
  assert.deepEqual(floor.acted, [{ code: "PKG-1003", lane: "inspect" }]);
  assert.deepEqual(await lens(), { status: "paid", on_hand: 3 });
});

test("a person approves: only then does the gate open, and the order and the stock follow what the sensor saw", async () => {
  await decide("PKG-1003", true);
  await floor.settled("PKG-1003", "shipped", 40);
  assert.deepEqual(floor.acted, [{ code: "PKG-1003", lane: "ship" }]);
  assert.deepEqual(await lens(), { status: "shipped", on_hand: 2 });
});

test("the station refuses when another package is on the pad, and when the override is on", async () => {
  await place("PKG-1005");
  floor.station.place({ package: "PKG-9999" });
  await request("PKG-1005", "inspect");
  await floor.settled("PKG-1005", "needs_attention", 40);
  assert.match((await floor.history("PKG-1005")).at(-1), /PKG-9999 is on the pad, not PKG-1005/);

  floor.station.override({ active: true });
  await place("PKG-1005");
  await request("PKG-1005", "inspect");
  await floor.settled("PKG-1005", "needs_attention", 40);
  assert.match((await floor.history("PKG-1005")).at(-1), /The manual override is on/);
  floor.station.override({ active: false });
  assert.deepEqual(floor.acted, []);
});

test("an answer that never comes is unknown, is not asked again, and the sensor settles it", async () => {
  await place("PKG-1005");
  floor.station.fault({ kind: "silent" });
  await request("PKG-1005", "inspect");
  await until("the gate's outcome", async () => (await floor.decision("PKG-1005")).outcome !== null, 60);
  assert.equal((await floor.decision("PKG-1005")).outcome, "unknown");
  await floor.settled("PKG-1005", "in_inspection", 60);
  const asked = await floor.rows("select appport_request as id from fulfillment.decisions where package = 'PKG-1005' and outcome in ('unknown', 'succeeded')");
  assert.equal(asked.length, 1, "nothing asked for it again");
  assert.equal((await operations("unknown")).filter((event) => event.payload.requestId === asked[0].id).length, 1, "and what asked, asked once");
  assert.equal(floor.acted.filter((move) => move.code === "PKG-1005").length, 1, "the gate moved once");
});

test("a station that is off gets nothing, and works again when it is back", async () => {
  await place("PKG-1004");
  floor.station.power({ on: false });
  await until("offline", async () => (await floor.events("physical.availability.changed")).at(-1).payload.data.to === "disconnected", 20);
  await request("PKG-1004", "inspect");
  await floor.settled("PKG-1004", "needs_attention", 40);
  assert.match((await floor.history("PKG-1004")).at(-1), /nothing was sent/);
  assert.deepEqual(floor.acted, []);
  floor.station.power({ on: true });
  await until("online", async () => (await floor.events("physical.availability.changed")).at(-1).payload.data.to === "connected", 20);
  await place("PKG-1004");
  await request("PKG-1004", "inspect");
  await floor.settled("PKG-1004", "in_inspection", 40);
});

test("the polling trigger brings what happened since it last looked, each once", async () => {
  const wanted = ["Manual override is on", "Manual override is off", "Station 1 is disconnected"];
  const lines = async () => (await floor.rows("select summary from fulfillment.journal where kind = 'station' order by id")).map((row) => row.summary);
  await until("the poll", async () => { const seen = await lines(); return wanted.every((line) => seen.includes(line)); }, 100);
  const seen = await lines();
  for (const line of wanted) assert.equal(seen.filter((s) => s === line).length, 1, line);
});
