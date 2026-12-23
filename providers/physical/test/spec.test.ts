/** This package's schemas are the published `appport.resources/1`, copied from rkendel1/appport `spec/schemas`. */
import { test } from "node:test";
import assert from "node:assert/strict";
import { readFileSync } from "node:fs";
import * as contract from "../src/contract.js";

test("the TypeScript contract is appport.resources/1", () => {
  const published = JSON.parse(readFileSync(new URL("../../test/fixtures/resources-1.schema.json", import.meta.url), "utf8")) as { $defs: Record<string, unknown> };
  const ours = {
    resource: contract.resourceSchema, state: contract.resourceStateSchema, event: contract.resourceEventSchema,
    invocationResult: contract.invocationResultSchema, deviceCommand: contract.deviceCommandSchema, deviceReply: contract.deviceReplySchema
  };
  assert.deepEqual(Object.fromEntries(Object.entries(ours).map(([name, schema]) => [name, schema.toJSONSchema()])), published.$defs);
});
