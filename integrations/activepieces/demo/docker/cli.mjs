#!/usr/bin/env node
/**
 *   npx @appport/activepieces-demo         start it, and remove it again on Ctrl-C
 *   npx @appport/activepieces-demo down    remove what is left of it
 *
 * LLM_BASE_URL, LLM_MODEL and LLM_API_KEY, for any OpenAI-compatible service with tool calls, give it an assistant.
 * A model on this machine is at http://host.docker.internal:<port>.
 */
import { spawn, spawnSync } from "node:child_process";
import { randomBytes } from "node:crypto";
import { fileURLToPath } from "node:url";

const folder = fileURLToPath(new URL("..", import.meta.url));
const secret = (bytes) => randomBytes(bytes).toString("hex");
const env = { ...process.env, AP_ENCRYPTION_KEY: secret(16), AP_JWT_SECRET: secret(32), ORDERS_PASSWORD: secret(16), AP_PASSWORD: `${secret(6)}Aa1!` };
const compose = (...args) => ["compose", "--project-directory", folder, "--file", `${folder}compose.yaml`, ...(process.env.DEMO_COMPOSE_FILE ? ["--file", process.env.DEMO_COMPOSE_FILE] : []), ...args];
const remove = () => spawnSync("docker", compose("down", "--volumes", "--timeout", "5"), { env, stdio: "inherit" });

if (spawnSync("docker", ["compose", "version"], { stdio: "ignore" }).status !== 0) {
  console.error("This needs Docker with Compose, and Docker has to be running: https://docs.docker.com/get-docker/");
  process.exit(1);
}
if (Boolean(process.env.LLM_BASE_URL) !== Boolean(process.env.LLM_MODEL)) {
  console.error("Set LLM_BASE_URL and LLM_MODEL together, or neither.");
  process.exit(1);
}
if (process.argv[2] === "down") process.exit(remove().status ?? 1);

console.log("Starting Activepieces, an order database and the floor. The first time, this downloads about 1 GB.\n");
const running = spawn("docker", compose("up", "--build", "--attach", "floor", "--no-log-prefix", "--abort-on-container-exit"), { env, stdio: "inherit" });
for (const signal of ["SIGINT", "SIGTERM"]) process.on(signal, () => undefined);
running.on("exit", (code) => { remove(); process.exit(code === 130 ? 0 : (code ?? 0)); });
