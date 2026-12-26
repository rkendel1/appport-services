/**
 * The provider against the contract it claims, over HTTP, in processes that are killed: over an embedded store, and over a FeltDB
 * server when FELTDB_SERVER_BIN names its binary (skipped without it, and reported as skipped).
 */
import assert from "node:assert/strict";
import { mkdtempSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { test } from "node:test";
import { createFeltDB } from "@feltdb/core";
import { evaluateFulfillment, fulfillmentClaims, contractDigest } from "@appport/protocol";
import { durableStateConformance, durableStateContract, DurableStateConformanceError, type DurableStateCall } from "@appport/testing/durable-state";
import { providerConformance } from "@appport/testing/providers";
import provider from "../src/index.js";
import contract from "../src/contract.json" with { type: "json" };
import { open, read, sell } from "./box-office.js";
import { FELTDB_SERVER, world, type Kind, type World } from "./world.js";

const KINDS = ["embedded", "server"] as const;
type Record_ = { id: string; version: string; value: Record<string, unknown> };

async function inWorld(kind: Kind, body: (world: World) => Promise<void>) {
  const running = await world(kind);
  try {
    await body(running);
  } finally {
    await running.close();
  }
}

const without = (kind: Kind) => (kind === "server" && !FELTDB_SERVER ? "FELTDB_SERVER_BIN is not set" : false);

for (const kind of [...KINDS, "sqlite"] as const) {
  const skip = without(kind);

  test(`${kind}: keeps every guarantee of the contract`, { skip }, () =>
    inWorld(kind, async (w) => {
      const report = await durableStateConformance({ ...w.callers, crash: () => w.crash(), loseNextAnswer: () => w.loseNextAnswer() }).catch((error: unknown) => {
        if (error instanceof DurableStateConformanceError) assert.fail(error.message);
        throw error;
      });
      assert.deepEqual(report.failures, []);
    }));

  test(`${kind}: one application, unchanged, sells every seat once while its answers get lost and the store is killed`, { skip }, () =>
    inWorld(kind, async (w) => {
      await open(w.callers.caller, "hamlet", 20);
      const selling = Array.from({ length: 30 }, (_, i) => sell(w.callers.caller, "hamlet", `order-${i}`));
      w.loseNextAnswer();
      await Promise.race(selling);
      await w.crash();
      const answers = await Promise.all(selling);
      const { records } = (await read(w.callers.caller, "state.query", { collection: "tickets", limit: 100 })) as { records: Record_[] };
      const { record } = (await read(w.callers.caller, "state.read", { collection: "shows", id: "hamlet" })) as { record: Record_ };
      assert.deepEqual([answers.filter((answer) => answer === "sold").length, records.length, record.value.sold], [20, 20, 20]);
      assert.deepEqual(records.map(({ id }) => id).sort(), answers.flatMap((answer, i) => (answer === "sold" ? [`order-${i}`] : [])).sort());
    }));
}

for (const kind of KINDS) {
  const skip = without(kind);

  test(`${kind}: a commit repeated after its record was written again does not answer a version that fits the record`, { skip }, () =>
    inWorld(kind, async (w) => {
      const commit = async (idempotencyKey: string, when: { absent: true } | { version: string }, n?: number) =>
        ((await w.callers.caller("state.commit", { writes: [{ collection: "c", id: "a", ...(n === undefined ? {} : { value: { n } }), when }] }, { idempotencyKey })) as { versions: { version: string }[] }).versions[0]!.version;
      const stale = (version: string) => assert.rejects(commit(`stale ${version}`, { version }, 0), (error: { details?: { reason?: string } }) => error.details?.reason === "VERSION_MISMATCH");
      const created = await commit("create", { absent: true }, 1);
      await w.crash();
      assert.equal(await commit("create", { absent: true }, 1), created, "nothing was written since: the first answer");
      const changed = await commit("change", { version: created }, 2);
      await commit("delete", { version: changed });
      const again = await commit("create again", { absent: true }, 3);
      await w.crash();
      await stale(await commit("create", { absent: true }, 1));
      await stale(await commit("change", { version: created }, 2));
      assert.equal(await commit("create again", { absent: true }, 3), again);
    }));

  test(`${kind}: AppPort finds its claims valid for this revision of the contract`, { skip }, () =>
    inWorld(kind, async (w) => {
      const manifest = await w.manifest();
      for (const { name } of durableStateContract().capabilities) {
        const claims = fulfillmentClaims(manifest, name, 1);
        assert.equal(claims.length, 1, name);
        const { status, findings } = evaluateFulfillment({ canonical: durableStateContract(), provider: manifest, capability: { name, version: 1 }, claim: claims[0]! });
        assert.equal(status, "valid", `${name}: ${JSON.stringify(findings)}`);
      }
    }));

  test(`${kind}: conforms as a provider package`, { skip }, () =>
    inWorld(kind, async (w) => {
      const path = mkdtempSync(join(tmpdir(), "appport-feltdb-conformance-"));
      try {
        await providerConformance(provider, {
          config: kind === "server" ? w.config : { path },
          credentials: w.key ? { key: w.key } : {},
          samples: { "state.read": { collection: "c", id: "a" }, "state.query": { collection: "c", limit: 1 }, "state.commit": { writes: [{ collection: "c", id: "conformance", value: { n: 1 }, when: { absent: true } }] } }
        });
      } finally {
        rmSync(path, { recursive: true, force: true });
      }
    }));
}

test("server: a commit that is repeated while the server is away, or overloaded, is not called failed, for it may have been made", { skip: without("server") }, () =>
  inWorld("server", async (w) => {
    const input = { writes: [{ collection: "c", id: "r", value: { n: 1 }, when: { absent: true as const } }] };
    const commit = () => w.direct()("state.commit", input, { idempotencyKey: "k" });
    await commit();
    for (const how of ["gone", "overloaded"] as const) {
      await w.hostWithoutServer(how);
      await assert.rejects(commit(), (error: { details?: { reason?: string } }) => {
        assert.equal(error.details?.reason, "EFFECT_OUTCOME_UNKNOWN", how);
        return true;
      });
      await w.serverBack();
    }
    await w.crash();
    assert.equal(((await commit()) as { versions: unknown[] }).versions.length, 1);
  }));

test("server: after a restore from a backup, work goes on, and a version from before it is refused and never mistaken", { skip: without("server") }, () =>
  inWorld("server", async (w) => {
    const commit = (key: string, version: string | undefined, value: Record<string, string | number>) =>
      w.callers.caller("state.commit", { writes: [{ collection: "c", id: "r", value, when: version === undefined ? { absent: true } : { version } }] }, { idempotencyKey: key }) as Promise<{ versions: { version: string }[] }>;
    const stored = async () => ((await read(w.callers.caller, "state.read", { collection: "c", id: "r" })) as { record: Record_ }).record;
    const created = (await commit("create", undefined, { n: 1 })).versions[0]!.version;
    let lost = "";
    await w.restoreServer(async () => {
      lost = (await commit("lost", created, { n: "made after the backup" })).versions[0]!.version;
      assert.equal((await stored()).version, lost);
    });
    assert.deepEqual((await stored()).value, { n: 1 });
    // The restored store reaches the same number again, for another value.
    const again = (await commit("again", (await stored()).version, { n: 2 })).versions[0]!.version;
    assert.equal((await stored()).version, again);
    await assert.rejects(commit("stale", lost, { n: "overwrites what it never saw" }), (error: { code?: string; details?: { reason?: string } }) => error.code === "CONFLICT" && error.details?.reason === "VERSION_MISMATCH");
    assert.deepEqual((await stored()).value, { n: 2 });
    await commit("next", again, { n: 3 });
  }));

test("server: a commit under way while only the server restarts is made once and answered", { skip: FELTDB_SERVER ? false : "FELTDB_SERVER_BIN is not set" }, () =>
  inWorld("server", async (w) => {
    let going = true;
    const answers: { i: number; error?: unknown }[] = [];
    const writing = (async () => {
      for (let i = 0; going; i += 1) {
        answers.push(await w.callers.caller("state.commit", { writes: [{ collection: "c", id: `r${i}`, value: { i }, when: { absent: true } }] }, { idempotencyKey: `k${i}` }).then(() => ({ i }), (error: unknown) => ({ i, error })));
      }
    })();
    while (answers.length < 30) await new Promise((resolve) => setTimeout(resolve, 5));
    await w.crashServerOnly();
    const before = answers.length;
    while (answers.length < before + 30) await new Promise((resolve) => setTimeout(resolve, 5));
    going = false;
    await writing;
    const { records } = (await w.callers.caller("state.query", { collection: "c", limit: 1000 })) as { records: Record_[] };
    const there = new Set(records.map((record) => record.value.i));
    for (const { i, error } of answers) {
      if (!error) assert.ok(there.has(i), `commit ${i} was acknowledged and is gone`);
      else assert.ok(!there.has(i) || /EFFECT_OUTCOME_UNKNOWN/.test(JSON.stringify((error as { details?: unknown }).details)), `commit ${i} was made and reported as ${error}`);
    }
  }));

test("the records move to another provider through the contract alone", { skip: FELTDB_SERVER ? false : "FELTDB_SERVER_BIN is not set" }, () =>
  inWorld("embedded", (from) =>
    inWorld("server", async (to) => {
      const collections = ["shows", "tickets"];
      const all = async (call: DurableStateCall, collection: string) => {
        const records: Record_[] = [];
        let after: string | undefined;
        do {
          const page = (await call("state.query", { collection, limit: 100, ...(after ? { after } : {}) })) as { records: Record_[]; next?: string };
          records.push(...page.records);
          after = page.next;
        } while (after);
        return records;
      };
      for (const collection of collections) {
        const writes = Array.from({ length: 100 }, (_, i) => ({ collection, id: `${collection}-${i}`, value: { i, price: i / 7, id: "its own" }, when: { absent: true } }));
        await from.callers.caller("state.commit", { writes }, { idempotencyKey: `fill-${collection}` });
      }
      for (const collection of collections) {
        const writes = (await all(from.callers.caller, collection)).map(({ id, value }) => ({ collection, id, value: value as never, when: { absent: true } }));
        await to.callers.caller("state.commit", { writes }, { idempotencyKey: `move-${collection}` });
      }
      for (const collection of collections) {
        const values = async (call: DurableStateCall) => Object.fromEntries((await all(call, collection)).map(({ id, value }) => [id, value]));
        assert.deepEqual(await values(to.callers.caller), await values(from.callers.caller));
      }
    })
  ));

test("a commit that names one record twice is refused before anything is written", () =>
  inWorld("embedded", async (w) => {
    const write = { collection: "c", id: "a", value: { n: 1 }, when: { absent: true } };
    await assert.rejects(w.callers.caller("state.commit", { writes: [write, write] }, { idempotencyKey: "twice" }), { code: "INVALID_REQUEST" });
    assert.deepEqual(await w.callers.caller("state.read", { collection: "c", id: "a" }), { record: null });
  }));

test("a commit whose outcome stayed open is settled for good, whichever it was", async () => {
  const path = mkdtempSync(join(tmpdir(), "appport-feltdb-settle-"));
  const db = createFeltDB({ path, namespace: "state" });
  try {
    const verify = (provider.capabilities.find((c) => c.options.name === "state.commit")!.options as unknown as { verify(call: object, context: object): Promise<{ outcome: string }> }).verify;
    const settle = (transactionId: string) => verify({ detail: { transactionId } }, { runtime: db });
    const operations = [{ collection: "state-c", id: "a", value: { value: { n: 1 } }, requireAbsent: true }];
    await db.transaction({ transactionId: "made", operations });
    assert.equal((await settle("made")).outcome, "succeeded");
    assert.equal((await settle("lost")).outcome, "failed");
    await assert.rejects(db.transaction({ transactionId: "lost", operations: [{ ...operations[0]!, id: "late" }] }), { code: "IDEMPOTENCY_CONFLICT" });
  } finally {
    await db.close();
    rmSync(path, { recursive: true, force: true });
  }
});

test("the contract in this package is the published one", () => {
  assert.equal(contractDigest(contract as never), contractDigest(durableStateContract()));
});
