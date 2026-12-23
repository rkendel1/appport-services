/** Starts the whole demo for a test, against the Activepieces that is running. Nothing in it is replaced. */
import { mkdtempSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { fromEnvironment, startDemo } from "./start.mjs";

export async function until(what, check, seconds = 60) {
  const end = Date.now() + seconds * 1000;
  for (;;) {
    const value = await check();
    if (value) return value;
    if (Date.now() > end) throw new Error(`Waited ${seconds} s for ${what}`);
    await new Promise((resolve) => setTimeout(resolve, 250));
  }
}

export async function floorUnderTest(t, over = {}) {
  const dir = mkdtempSync(join(tmpdir(), "floor-"));
  const demo = await startDemo({ ...fromEnvironment(), dir, ...over });
  t.after(async () => { await demo.close(); rmSync(dir, { recursive: true, force: true }); });
  const rows = async (query, ...values) => (await demo.database.query(query, values)).rows;
  const status = async (code) => (await rows("select status from fulfillment.packages where code = $1", code))[0]?.status;
  const events = async (name) => { const { entries } = await demo.host.eventLog.read(undefined, 5000); return entries.map((entry) => entry.event).filter((event) => event.event.name === name); };
  await until("the station", async () => (await events("physical.availability.changed")).at(-1)?.payload.data.to === "connected");
  return {
    ...demo, rows, status, events, station: demo.simulator.controls, acted: demo.simulator.acted,
    settled: (code, expected, seconds) => until(`${code} to be ${expected}`, async () => (await status(code)) === expected, seconds),
    history: async (code) => (await rows("select kind, summary from fulfillment.journal where package = $1 order by id", code)).map((row) => `${row.kind}: ${row.summary}`),
    decision: async (code) => (await rows("select * from fulfillment.decisions where package = $1 order by created_at desc limit 1", code))[0],
  };
}

/** What an MCP tool of this server answered, out of the text around it. */
export function answerOf(result) {
  const text = result.content.map((part) => part.text ?? "").join("\n");
  const json = /```json\n([\s\S]*?)\n```/.exec(text)?.[1];
  return { text, value: json === undefined ? undefined : JSON.parse(json).body?.response };
}
