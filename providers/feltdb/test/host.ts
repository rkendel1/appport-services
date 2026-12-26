/**
 * Serves the provider over HTTP as any AppPort host does, in a process of its own that a test can kill.
 *   node host.js <port> <config as JSON>       STATE_CALLERS: { "<bearer token>": { "id": "app", "may": ["state.read"] } }       FELTDB_KEY
 */
import { createApplication, instantiateProvider, MemoryExternalCallRecorder } from "@appport/core";
import { permissionAuthorizer } from "@appport/authorization";
import { createServer } from "@appport/server";
import { serve } from "@appport/server/node";
import feltdb, { FELTDB_PROVIDER_VERSION } from "../src/index.js";
import { sqlite } from "./sqlite.js";

const [port, config] = process.argv.slice(2);
const callers = JSON.parse(process.env.STATE_CALLERS!) as Record<string, { id: string; may: string[] }>;
const quiet = { debug() {}, info() {}, warn() {}, error() {} };
const provider = (JSON.parse(config!) as { sqlite?: string }).sqlite ? (sqlite as never as typeof feltdb) : feltdb;
const instance = await provider.start({ name: "state", config: JSON.parse(config!), credential: async () => process.env.FELTDB_KEY ?? null, log: quiet, signal: new AbortController().signal });
const application = createApplication({
  application: { id: "org.example.state", name: "State", version: FELTDB_PROVIDER_VERSION },
  mode: "production",
  logger: quiet,
  capabilities: instantiateProvider(provider, instance, { name: "state", recorder: new MemoryExternalCallRecorder() }),
  authorizer: permissionAuthorizer({ resolvePermissions: ({ principal }) => Object.values(callers).find((caller) => caller.id === principal?.id)?.may ?? [] })
});
const authenticate = ({ headers }: { headers?: Record<string, string | string[] | undefined> }) => {
  const caller = callers[/^Bearer (.+)$/.exec(String(headers?.authorization ?? ""))?.[1] ?? ""];
  return caller ? { principal: { id: caller.id, type: "application" as const } } : {};
};
await serve({ server: createServer({ application, authenticate: authenticate as never }), port: Number(port), host: "127.0.0.1", websocket: false });
