/**
 * Starts the floor and puts its flows into an Activepieces that is already running.
 *
 *   node start.mjs              with the simulated station
 *   node start.mjs --hardware   with a real one: `firmware/station` on an ESP32, and FLOOR_BIND set to this machine's address
 *
 * It empties and fills the schema `fulfillment` of DATABASE_URL each time, and publishes flows with fixed names.
 */
import { randomBytes } from "node:crypto";
import { existsSync, mkdirSync, readFileSync, writeFileSync } from "node:fs";
import { join, resolve } from "node:path";
import { pathToFileURL } from "node:url";
import pg from "pg";
import { activepieces } from "./activepieces/api.mjs";
import { setUp } from "./activepieces/setup.mjs";
import { startAssistant } from "./assistant/assistant.mjs";
import { startBoard } from "./board/board.mjs";
import { startBroker } from "./floor/broker.mjs";
import { startFloor } from "./floor/host.mjs";
import { startSimulator } from "./floor/simulator.mjs";

export async function startDemo({ dir, hardware = false, bind = "127.0.0.1", boardBind, ap, databaseUrl, model, patienceSeconds, ports = {}, log = () => {} }) {
  mkdirSync(dir, { recursive: true, mode: 0o700 });
  const secretFile = join(dir, "secrets.json");
  if (!existsSync(secretFile)) writeFileSync(secretFile, JSON.stringify({ webhook: randomBytes(32).toString("hex"), services: randomBytes(32).toString("hex") }), { mode: 0o600 });
  const secrets = JSON.parse(readFileSync(secretFile, "utf8"));

  const database = new pg.Pool({ connectionString: databaseUrl, max: 6 });
  await database.query(readFileSync(new URL("./business/schema.sql", import.meta.url), "utf8"));
  const broker = await startBroker({ dir: join(dir, "broker"), port: ports.broker ?? 1883, bind });
  const floorDir = join(dir, "floor");
  const host = await startFloor({ dir: floorDir, broker: broker.url, login: broker.logins.floor, port: ports.floor ?? 4700, log });
  const simulator = hardware ? undefined : await startSimulator({ broker: broker.url, login: broker.logins.station, port: ports.simulator ?? 4701 });
  const floor = { dir: floorDir, url: `http://127.0.0.1:${host.port}`, tokens: JSON.parse(readFileSync(join(floorDir, "tokens.json"), "utf8")), webhookSecret: secrets.webhook };

  const flowEngine = await activepieces(ap);
  const assistant = await startAssistant({ activepieces: flowEngine, database, model, secret: secrets.services, port: ports.assistant ?? 4710 });
  const boardPort = ports.board ?? 4720;
  const { proposals } = await setUp({
    ap: flowEngine, floor, patienceSeconds, database: new URL(databaseUrl), mcpTools: ["ap_run_action", "ap_test_flow", "ap_test_step", "ap_retry_run", "ap_build_flow", "ap_create_flow", "ap_apply_flow_operations", "ap_update_step", "ap_change_flow_status", "ap_lock_and_publish", "ap_delete_flow"],
    services: { secret: secrets.services, assistant: assistant.url, board: `http://127.0.0.1:${boardPort}`, activepieces: ap.url },
  });
  assistant.sendProposalsTo(proposals);
  const board = await startBoard({ floor, activepieces: flowEngine, database, assistant, simulator, secret: secrets.services, port: boardPort, bind: boardBind });
  return {
    board, broker, floor, host, simulator, assistant, database, flowEngine,
    async close() { await board.close(); await assistant.close(); await simulator?.close(); await host.close(); await broker.close(); await database.end(); },
  };
}

export const fromEnvironment = (env = process.env) => ({
  dir: resolve(env.DEMO_DIR ?? "./state"),
  bind: env.FLOOR_BIND ?? "127.0.0.1",
  databaseUrl: env.DATABASE_URL ?? "postgres://fulfillment:fulfillment@127.0.0.1:5432/fulfillment",
  ap: { url: env.AP_URL ?? "http://127.0.0.1:3000", email: env.AP_EMAIL ?? "dev@ap.com", password: env.AP_PASSWORD ?? "12345678" },
  boardBind: env.BOARD_BIND,
  model: env.LLM_BASE_URL ? { url: env.LLM_BASE_URL, name: env.LLM_MODEL, key: env.LLM_API_KEY, extra: env.LLM_EXTRA ? JSON.parse(env.LLM_EXTRA) : {} } : undefined,
});

if (import.meta.url === pathToFileURL(process.argv[1] ?? "").href) {
  const hardware = process.argv.includes("--hardware");
  const demo = await startDemo({ ...fromEnvironment(), hardware, log: (message) => console.log(`${new Date().toISOString()} ${message}`) });
  console.log(`\nThe board: ${demo.board.url}`);
  console.log(hardware ? `Flash firmware/station with broker ${demo.broker.url}; its login is in ${join(fromEnvironment().dir, "broker", "logins.json")}` : "The station is SIMULATED. No hardware is involved.");
  for (const signal of ["SIGTERM", "SIGINT"]) process.once(signal, () => void demo.close().then(() => process.exit(0)));
}
