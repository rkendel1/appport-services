/**
 * What the contract costs compared with calling FeltDB directly: one record read, and one replaced, each a thousand times.
 *   npm run build && FELTDB_SERVER_BIN=… node dist/test/overhead.js        about half a minute
 */
import { mkdtempSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { createFeltDB } from "@feltdb/core";
import { FELTDB_SERVER, world, type Kind } from "./world.js";

const COUNT = 1000;
const value = (n: number) => ({ title: `Note ${n}`, rank: n, body: "x".repeat(200) });

async function timed(work: (n: number) => Promise<unknown>) {
  const times: number[] = [];
  for (let n = 1; n <= COUNT; n += 1) {
    const start = performance.now();
    await work(n);
    times.push(performance.now() - start);
  }
  times.sort((a, b) => a - b);
  return { p50_ms: Number(times[COUNT / 2]!.toPrecision(3)), p99_ms: Number(times[Math.floor(COUNT * 0.99)]!.toPrecision(3)) };
}

const result: Record<string, unknown> = { measured: new Date().toISOString(), node: process.version, server: FELTDB_SERVER };
for (const kind of ["embedded", ...(FELTDB_SERVER ? ["server"] : []), "sqlite"] as Kind[]) {
  const w = await world(kind);
  const call = w.direct();
  let version = ((await call("state.commit", { writes: [{ collection: "notes", id: "a", value: value(0), when: { absent: true } }] }, { idempotencyKey: "first" })) as { versions: { version: string }[] }).versions[0]!.version;
  const contract = {
    replace: await timed(async (n) => {
      const answer = (await call("state.commit", { writes: [{ collection: "notes", id: "a", value: value(n), when: { version } }] }, { idempotencyKey: `n${n}` })) as { versions: { version: string }[] };
      version = answer.versions[0]!.version;
    }),
    read: await timed(() => call("state.read", { collection: "notes", id: "a" }))
  };
  let directly: unknown;
  if (kind !== "sqlite") {
    const path = mkdtempSync(join(tmpdir(), "appport-feltdb-overhead-"));
    const db = kind === "server" ? createFeltDB({ server: { url: w.config.url!, token: w.key! } }) : createFeltDB({ path });
    await db.collection("direct").insert(value(0), "a");
    let at = ((await db.collection("direct").get("a")) as unknown as { __version: number }).__version;
    directly = {
      replace: await timed(async (n) => {
        await db.transaction((tx) => void tx.collection("direct").set("a", value(n), { expectedVersion: at }), { transactionId: `d${n}` });
        at += 1;
      }),
      read: await timed(() => db.collection("direct").get("a"))
    };
    await db.close();
    rmSync(path, { recursive: true, force: true });
  }
  result[kind] = { through_the_contract_over_http: contract, ...(directly ? { directly } : {}) };
  await w.close();
}
console.log(JSON.stringify(result, null, 2));
process.exit(0);
