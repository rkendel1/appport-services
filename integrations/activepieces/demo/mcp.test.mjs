/**
 * AppPort capabilities through Activepieces' own MCP server, with an ordinary MCP client and no language model: what is
 * found, what its descriptions and schemas say, what is allowed, and what is refused by whom.
 *
 * The assistant is given a model that is not there, so nothing here depends on one, and a package it never answers for
 * is part of what is tested.
 */
import assert from "node:assert/strict";
import { before, after, test } from "node:test";
import { mcpClient } from "./activepieces/mcp.mjs";
import { answerOf, floorUnderTest, until } from "./test-support.mjs";

const closing = [];
let floor, client, tools;
const named = (name) => tools.find((tool) => tool.name.startsWith(name)) ?? assert.fail(`no tool ${name}`);
const call = async (name, input = {}) => answerOf(await client.callTool({ name: tools.some((t) => t.name === name) ? name : named(name).name, arguments: input }, undefined, { timeout: 90_000 }));

before(async () => {
  floor = await floorUnderTest({ after: (close) => closing.push(close) }, { model: { url: "http://127.0.0.1:9/v1", name: "none" } });
  client = await mcpClient(floor.flowEngine, "test");
  ({ tools } = await client.listTools());
});
after(async () => { await client?.close(); for (const close of closing) await close(); });

test("each published capability is a tool with its own name, description and typed parameters", () => {
  const gate = named("station1_gate_route");
  assert.match(gate.description, /Opens the gate toward a lane for the package on the intake pad/);
  assert.match(gate.description, /Permission needed: `physical\.actuate`, `gate\.operate`/);
  assert.deepEqual(gate.inputSchema.required, ["package", "lane"]);
  assert.equal(gate.inputSchema.properties.lane.type, "string");
  assert.match(gate.inputSchema.properties.lane.description, /ship: to the carrier.*One of: ship, inspect/s);
  assert.match(JSON.stringify(gate.inputSchema.properties.openSeconds), /number.*minimum 1, maximum 10/s);
  const look = named("station1_intake_look");
  assert.match(look.description, /Reads only\. Changes nothing\./);
  assert.deepEqual(look.inputSchema.properties, {});
  assert.equal(tools.some((tool) => /physical_actuate|events_submit|arrived|confirmed/.test(tool.name)), false, "nothing that was not published, and no event, is a tool");
});

test("a read through a tool is a read of the station", async () => {
  floor.station.place({ package: "PKG-1004" });
  await until("the pad", async () => (await call("station1_intake_look")).value.output.output.code === "PKG-1004", 20);
  const { value } = await call("physical_resources_state", { resource: "station-1" });
  assert.equal(value.output.availability, "connected");
  assert.equal(value.output.properties.hardware.value, "simulator");
});

test("seeing the gate's tool gives nobody the gate: the floor refuses the assistant's connection, and says what is missing", async () => {
  const { value } = await call("station1_gate_route", { package: "PKG-1004", lane: "ship" });
  assert.equal(value.outcome, "rejected");
  assert.equal(value.error.code, "FORBIDDEN");
  assert.match(value.error.message, /physical\.actuate, gate\.operate/);
  const refusal = (await floor.events("floor.operation.recorded")).findLast((event) => event.payload.operation === "station1.gate.route@1");
  assert.deepEqual([refusal.payload.principal, refusal.payload.outcome], ["assistant", "rejected"]);
  assert.deepEqual(floor.acted, []);
});

test("input that does not fit is refused by the application and moves nothing", async () => {
  const { value } = await call("station1_light_signal", { state: "purple" });
  assert.equal(value.outcome, "rejected");
  assert.equal(value.error.code, "INVALID_INPUT");
});

test("an MCP client that asks for a package to be moved meets the same policy as a package that arrives", async () => {
  await floor.settled("PKG-1004", "at_intake", 20);
  const asked = await call("next_authorized_operation", { package: "PKG-1004" });
  assert.equal(asked.value.verdict, "refuse");
  assert.deepEqual(asked.value.reasons, ["Order SO-504 is cancelled."]);
  assert.equal(await floor.decision("PKG-1004"), undefined, "asking changes nothing");

  const refused = await call("request_routing", { package: "PKG-1004", lane: "ship", reason: "The customer is in a hurry" });
  assert.equal(refused.value.verdict, "refuse");
  await floor.settled("PKG-1004", "held", 20);
  assert.deepEqual(floor.acted, []);

  const allowed = await call("request_routing", { package: "PKG-1004", lane: "inspect", reason: "It was cancelled" });
  assert.equal(allowed.value.verdict, "allow");
  await floor.settled("PKG-1004", "in_inspection", 40);
  assert.deepEqual(floor.acted, [{ code: "PKG-1004", lane: "inspect" }]);
  const [order] = await floor.rows("select status from fulfillment.orders where id = 'SO-504'");
  assert.equal(order.status, "cancelled");
});

test("without publishing anything, a client can find, describe and use a capability with Activepieces' generic tools", async (t) => {
  assert.equal(tools.some((tool) => tool.name === "ap_run_action"), false, "the demo switches it off: it can use any connection of the project");
  await floor.flowEngine.setMcpTools([]);
  const open = await mcpClient(floor.flowEngine, "test-open");
  t.after(() => open.close());
  const use = async (name, input) => { const result = await open.callTool({ name, arguments: input }, undefined, { timeout: 90_000 }); return result.content.map((part) => part.text ?? "").join("\n"); };
  const piece = { pieceName: "@activepieces/piece-appport", type: "action" };

  assert.match(await use("ap_research_pieces", { pieceNames: [piece.pieceName] }), /invoke_capability[\s\S]*read_capability|read_capability[\s\S]*invoke_capability/);
  assert.match(await use("ap_list_connections", {}), /floor-assistant/);
  const options = await use("ap_resolve_property_options", { ...piece, actionOrTriggerName: "read_capability", propertyName: "capability", auth: "floor-assistant" });
  assert.match(options, /station1\.intake\.look@1/);
  assert.doesNotMatch(options, /station1\.gate\.route@1/, "what moves something is not offered as a read");
  const fields = await use("ap_resolve_property_chain", { ...piece, actionOrTriggerName: "invoke_capability", auth: "floor-assistant", propertyChain: [{ propertyName: "capability", selectedValue: "station1.gate.route@1" }, { propertyName: "input" }] });
  assert.match(fields, /openSeconds/);
  assert.match(fields, /ship/);

  const read = await use("ap_run_action", { pieceName: piece.pieceName, actionName: "read_capability", connectionExternalId: "floor-assistant", input: { capability: "station1.intake.look@1", input: {} } });
  assert.match(read, /"outcome":\s*"succeeded"/);
  const gate = { capability: "station1.gate.route@1", input: { package: "PKG-1004", lane: "ship" }, onFailure: "stop" };
  const denied = await use("ap_run_action", { pieceName: piece.pieceName, actionName: "invoke_capability", connectionExternalId: "floor-assistant", input: gate });
  assert.match(denied, /refused station1\.gate\.route@1, and nothing was changed\. FORBIDDEN: Missing permission: physical\.actuate, gate\.operate/);
  const wrong = await use("ap_run_action", { pieceName: piece.pieceName, actionName: "read_capability", connectionExternalId: "floor-workflow", input: { capability: "station1.gate.route@1", input: gate.input } });
  assert.match(wrong, /does not declare it as read-only/);
  assert.equal(floor.acted.length, 1);

  const listed = await use("ap_run_action", { pieceName: piece.pieceName, actionName: "describe_application", connectionExternalId: "floor-assistant", input: { search: "gate lane" } });
  assert.match(listed, /station1\.gate\.route@1/);
  assert.match(listed, /gate\.operate/);
  const [gateRun] = await floor.rows("select appport_request as id from fulfillment.decisions where package = 'PKG-1004' and outcome = 'succeeded'");
  const outcomeOf = (connection) => use("ap_run_action", { pieceName: piece.pieceName, actionName: "check_outcome", connectionExternalId: connection, input: { requestId: gateRun.id } });
  assert.match(await outcomeOf("floor-workflow"), /"status":\s*"succeeded"/);
  assert.match(await outcomeOf("floor-assistant"), /"status":\s*"unrecorded"/, "what one connection did is not told to another");
});
