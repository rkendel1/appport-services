/** The provider as a user of it runs it: a host process, reached over HTTP, and behind it a store in a directory, a FeltDB server with keys, or SQLite. */
import { execFileSync, spawn, type ChildProcess } from "node:child_process";
import { createHash } from "node:crypto";
import { mkdirSync, mkdtempSync, readFileSync, rmSync } from "node:fs";
import { createServer, type Server } from "node:http";
import { createServer as createSocketServer } from "node:net";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { setTimeout as sleep } from "node:timers/promises";
import { fileURLToPath } from "node:url";
import { createClient } from "@appport/client";
import { createHttpTransport } from "@appport/transport-http";
import type { AppPortManifest } from "@appport/protocol";
import type { DurableStateCall } from "@appport/testing/durable-state";

export const FELTDB_SERVER = process.env.FELTDB_SERVER_BIN;

const CALLERS = {
  app: { id: "box-office", may: ["state.read", "state.write"] },
  other: { id: "back-office", may: ["state.read", "state.write"] },
  auditor: { id: "auditor", may: ["state.read"] }
};

const freePort = () => new Promise<number>((resolve) => {
  const socket = createSocketServer();
  socket.listen(0, "127.0.0.1", () => {
    const { port } = socket.address() as { port: number };
    socket.close(() => resolve(port));
  });
});

async function start(command: string, args: string[], env: Record<string, string>, answers: string): Promise<ChildProcess> {
  const child = spawn(command, args, { env: { PATH: process.env.PATH ?? "", ...env }, stdio: ["ignore", "ignore", "pipe"] });
  let said = "";
  child.stderr!.on("data", (chunk) => (said += chunk));
  for (let i = 0; i < 1500; i += 1) {
    if (child.exitCode !== null) break;
    if (await fetch(answers).then((response) => response.status < 500, () => false)) return child;
    await sleep(10);
  }
  child.kill("SIGKILL");
  throw new Error(`${command} did not start: ${said}`);
}

const kill = (child: ChildProcess) => new Promise<void>((resolve) => (child.exitCode !== null || child.signalCode ? resolve() : (child.once("exit", () => resolve()), child.kill("SIGKILL"))));

export interface World {
  readonly callers: { caller: DurableStateCall; otherCaller: DurableStateCall; reader: DurableStateCall; stranger: DurableStateCall };
  manifest(): Promise<AppPortManifest>;
  /** The host itself, without the network that loses answers in between. */
  direct(): DurableStateCall;
  readonly config: Record<string, string>;
  readonly key: string | undefined;
  crash(): Promise<void>;
  crashServerOnly(): Promise<void>;
  /** A new host process, with the server gone, or turning every request away, until `serverBack`. */
  hostWithoutServer(server: "gone" | "overloaded"): Promise<void>;
  serverBack(): Promise<void>;
  /** Stops the server, does `meanwhile` on the store that a backup was taken of, and starts the server on that backup. */
  restoreServer(meanwhile: () => Promise<void>): Promise<void>;
  loseNextAnswer(): void;
  close(): Promise<void>;
}

export type Kind = "embedded" | "server" | "sqlite";

export async function world(kind: Kind): Promise<World> {
  const root = mkdtempSync(join(tmpdir(), `appport-feltdb-${kind}-`));
  let config: Record<string, string> = kind === "sqlite" ? { sqlite: join(root, "store.db") } : { path: join(root, "store") };
  let key: string | undefined;
  let server: ChildProcess | undefined;
  let overloaded: Server | undefined;
  let serverUp = async () => {};
  let data = join(root, "state.log");
  if (kind === "server") {
    const [keys, secret, port] = [join(root, "keys.json"), join(root, "secret"), await freePort()];
    execFileSync(FELTDB_SERVER!, ["keys", "create", "--keys", keys, "--name", "operator", "--namespace", "*", "--scope", "*", "--secret-file", secret], { stdio: "ignore" });
    config = { url: `http://127.0.0.1:${port}` };
    serverUp = async () => void (server = await start(FELTDB_SERVER!, ["--port", String(port), "--data", data, "--keys", keys, "--auth"], { FELTDB_MASTER_KEY: createHash("sha256").update(root).digest("hex") }, `${config.url}/ready`));
    await serverUp();
    // As `feltdb provision` does it: an application of its own on the server, and its key.
    const response = await fetch(`${config.url}/api/provision`, { method: "POST", headers: { "content-type": "application/json", authorization: `Bearer ${readFileSync(secret, "utf8").trim()}` }, body: JSON.stringify({ name: "state" }) });
    const provisioned = (await response.json()) as { key?: { secret: string } };
    if (!provisioned.key) throw new Error(`The server did not provision the application: ${response.status} ${JSON.stringify(provisioned)}`);
    key = provisioned.key.secret;
  } else if (config.path) mkdirSync(config.path, { recursive: true });

  const hostPort = await freePort();
  const base = `http://127.0.0.1:${hostPort}`;
  const env = { STATE_CALLERS: JSON.stringify(CALLERS), ...(key ? { FELTDB_KEY: key } : {}) };
  const hostUp = () => start(process.execPath, [fileURLToPath(new URL("./host.js", import.meta.url)), String(hostPort), JSON.stringify(config)], env, `${base}/.well-known/appport`);
  let host = await hostUp();

  // Between caller and host: a network that can lose an answer after the work is done.
  let lose = false;
  const network: Server = createServer(async (request, response) => {
    const body: Buffer[] = [];
    for await (const chunk of request) body.push(chunk as Buffer);
    const headers = Object.fromEntries(Object.entries(request.headers).filter(([name]) => !["host", "connection", "content-length"].includes(name))) as Record<string, string>;
    const answer = await fetch(base + request.url, { method: request.method!, headers, ...(body.length ? { body: Buffer.concat(body) } : {}) }).then(async (r) => ({ status: r.status, type: r.headers.get("content-type") ?? "application/json", body: Buffer.from(await r.arrayBuffer()) }), () => undefined);
    if (!answer || (lose && request.method === "POST")) {
      lose = false;
      request.socket.destroy();
      return;
    }
    response.writeHead(answer.status, { "content-type": answer.type }).end(answer.body);
  });
  await new Promise<void>((resolve) => network.listen(0, "127.0.0.1", resolve));
  const url = `http://127.0.0.1:${(network.address() as { port: number }).port}/appport`;
  const as = (token?: string, to = url): DurableStateCall => {
    const client = createClient({ transport: createHttpTransport({ url: to, ...(token ? { headers: { authorization: `Bearer ${token}` } } : {}) }) });
    return (capability, input, options) => client.call(capability, input, options);
  };

  return {
    callers: { caller: as("app"), otherCaller: as("other"), reader: as("auditor"), stranger: as() },
    direct: () => as("app", `${base}/appport`),
    manifest: () => createClient({ transport: createHttpTransport({ url: `${base}/appport`, headers: { authorization: "Bearer app" } }) }).load(),
    config,
    key,
    async crash() {
      if (server) await Promise.all([kill(server), kill(host)]);
      else await kill(host);
      await serverUp();
      host = await hostUp();
    },
    async crashServerOnly() {
      await kill(server!);
      await serverUp();
    },
    async hostWithoutServer(how) {
      await Promise.all([kill(server!), kill(host)]);
      if (how === "overloaded") {
        overloaded = createServer((_request, response) => void response.writeHead(503, { "content-type": "application/json" }).end(JSON.stringify({ code: "SERVICE_OVERLOADED", error: "The server is overloaded" })));
        await new Promise<void>((resolve) => overloaded!.listen(Number(new URL(config.url!).port), "127.0.0.1", resolve));
      }
      host = await hostUp();
    },
    async serverBack() {
      overloaded?.closeAllConnections();
      await new Promise<void>((resolve) => (overloaded ? overloaded.close(() => resolve()) : resolve()));
      overloaded = undefined;
      await serverUp();
    },
    async restoreServer(meanwhile) {
      const backup = (...args: string[]) => execFileSync(FELTDB_SERVER!, ["backup", ...args], { stdio: "ignore" });
      await kill(server!);
      backup("create", "--data", data, "--keys", join(root, "keys.json"), "--output", join(root, "backup"));
      await serverUp();
      await meanwhile();
      await kill(server!);
      backup("restore", "--archive", join(root, "backup"), "--output", join(root, "restored"));
      data = join(root, "restored", "files", "state.log");
      await serverUp();
    },
    loseNextAnswer: () => void (lose = true),
    async close() {
      await Promise.all([kill(host), ...(server ? [kill(server)] : [])]);
      for (const listening of [network, overloaded]) {
        listening?.closeAllConnections();
        listening?.close();
      }
      rmSync(root, { recursive: true, force: true });
    }
  };
}
