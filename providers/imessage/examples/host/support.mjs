/** Runs host.mjs as its own process, and speaks to it as an application does. For the checks in this directory. */
import { spawn } from "node:child_process";
import { readFileSync } from "node:fs";
import { createServer } from "node:net";
import { join } from "node:path";
import { createClient } from "@appport/client";
import { createHttpTransport } from "@appport/transport-http";

const freePort = () => new Promise((done) => { const s = createServer().listen(0, "127.0.0.1", () => { const { port } = s.address(); s.close(() => done(port)); }); });

/** `dir` keeps the host's tokens and events; started again after `kill`, it has the same address and the same past. */
export async function hostAt(dir, accounts) {
  const port = await freePort();
  const env = { ...process.env, HOST_DIR: dir, PORT: String(port), ACCOUNTS: JSON.stringify(accounts) };
  const host = { url: `http://127.0.0.1:${port}/appport`, log: "" };
  host.up = async () => {
    host.child = spawn(process.execPath, [join(import.meta.dirname, "host.mjs")], { env, stdio: ["ignore", "pipe", "pipe"] });
    host.child.stderr.on("data", (d) => (host.log += d));
    await new Promise((done, fail) => { host.child.stdout.once("data", done); host.child.once("exit", (code) => fail(new Error(`the host ended with ${code}: ${host.log}`))); });
    host.child.removeAllListeners("exit");
  };
  host.kill = () => new Promise((done) => { host.child.once("exit", done); host.child.kill("SIGKILL"); });
  host.token = (client) => JSON.parse(readFileSync(join(dir, "tokens.json"), "utf8"))[client];
  host.client = (as) => createClient({ transport: createHttpTransport({ url: host.url, headers: { authorization: `Bearer ${host.token(as)}` } }) });
  await host.up();
  return host;
}
