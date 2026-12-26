/**
 * Another store behind the same contract, only to test that nothing in the contract, or in an application written to it, is FeltDB's
 * own. Not a product: one process, one SQLite file.
 */
import { createHash } from "node:crypto";
import { DatabaseSync } from "node:sqlite";
import { defineProvider, effectFailed, providerCapability, type ProviderCallContext, type ProviderDefinition } from "@appport/core";
import { canonicalize, claimFor, type JsonValue } from "@appport/protocol";
import { fromJSONSchema, s } from "@appport/schema";
import { durableStateContract } from "@appport/testing/durable-state";

interface Write { collection: string; id: string; value?: Record<string, unknown>; when: { absent: true } | { version: string } }
interface Row { id: string; version: number; value: string }
type Context = ProviderCallContext<DatabaseSync>;

const contract = durableStateContract();
const digestOf = (value: unknown) => createHash("sha256").update(canonicalize(value as JsonValue)).digest("hex");
const view = (row: Row | undefined) => (row ? { id: row.id, version: `v${row.version}`, value: JSON.parse(row.value) as Record<string, unknown> } : null);

function commit({ writes }: { writes: Write[] }, { provider, principal, idempotencyKey }: Context) {
  const db = provider.runtime;
  const key = digestOf([principal?.id ?? "", idempotencyKey ?? ""]);
  const digest = digestOf(writes);
  db.exec("BEGIN IMMEDIATE");
  try {
    const made = db.prepare("SELECT digest, output FROM commits WHERE key = ?").get(key) as { digest: string; output: string } | undefined;
    if (made && made.digest !== digest) throw effectFailed("CONFLICT", "This idempotency key named other writes.", { reason: "IDEMPOTENCY_KEY_REUSED" });
    if (made) {
      db.exec("COMMIT");
      return JSON.parse(made.output) as object;
    }
    const versions = writes.map(({ collection, id, value, when }) => {
      const row = db.prepare("SELECT version FROM records WHERE collection = ? AND id = ?").get(collection, id) as { version: number } | undefined;
      if ("absent" in when ? row : !row || when.version !== `v${row.version}`) throw effectFailed("CONFLICT", "A record is not as its write expects.", { reason: "VERSION_MISMATCH", collection, id });
      if (!value) {
        db.prepare("DELETE FROM records WHERE collection = ? AND id = ?").run(collection, id);
        return { collection, id, version: null };
      }
      // One counter for the whole store: a version is never used again, for any record.
      const { next } = db.prepare("UPDATE counter SET next = next + 1 RETURNING next").get() as { next: number };
      db.prepare("INSERT OR REPLACE INTO records VALUES (?, ?, ?, ?)").run(collection, id, next, JSON.stringify(value));
      return { collection, id, version: `v${next}` };
    });
    db.prepare("INSERT INTO commits VALUES (?, ?, ?)").run(key, digest, JSON.stringify({ versions }));
    db.exec("COMMIT");
    return { versions };
  } catch (error) {
    db.exec("ROLLBACK");
    throw error;
  }
}

function capability(name: string, handler: unknown, options: object = {}) {
  const { inputSchema, outputSchema, effect, authorization } = contract.capabilities.find((entry) => entry.name === name)!.definitions![0]! as never as { inputSchema: never; outputSchema: never; effect: "observation" | "consequential"; authorization: string[] };
  return providerCapability<DatabaseSync, never, never>({ name, version: 1, effect, authorization, input: fromJSONSchema(inputSchema), output: fromJSONSchema(outputSchema), fulfills: [claimFor(contract, name, 1)], handler, ...options } as never);
}

export const sqlite: ProviderDefinition<{ sqlite: string }, DatabaseSync> = defineProvider<{ sqlite: string }, DatabaseSync>({
  id: "sqlite-state",
  version: "0.0.0",
  configuration: s.object({ sqlite: s.string() }),
  capabilities: [
    capability("state.read", ({ collection, id }: { collection: string; id: string }, { provider }: Context) => ({
      record: view(provider.runtime.prepare("SELECT id, version, value FROM records WHERE collection = ? AND id = ?").get(collection, id) as Row | undefined)
    })),
    capability("state.query", ({ collection, limit, after }: { collection: string; limit: number; after?: string }, { provider }: Context) => {
      const rows = provider.runtime.prepare("SELECT id, version, value FROM records WHERE collection = ? AND id > ? ORDER BY id LIMIT ?").all(collection, after ?? "", limit + 1) as unknown as Row[];
      return { records: rows.slice(0, limit).map(view), ...(rows.length > limit ? { next: rows[limit - 1]!.id } : {}) };
    }),
    capability("state.commit", commit, { idempotency: { required: true }, integration: (contract.attributes!["appport.integration/1"] as { capabilities: Record<string, object> }).capabilities["state.commit@1"] })
  ],
  async start({ config }) {
    const db = new DatabaseSync(config.sqlite);
    db.exec(`PRAGMA journal_mode = WAL; PRAGMA synchronous = FULL;
      CREATE TABLE IF NOT EXISTS records (collection TEXT, id TEXT, version INTEGER, value TEXT, PRIMARY KEY (collection, id));
      CREATE TABLE IF NOT EXISTS commits (key TEXT PRIMARY KEY, digest TEXT, output TEXT);
      CREATE TABLE IF NOT EXISTS counter (next INTEGER); INSERT INTO counter SELECT 0 WHERE NOT EXISTS (SELECT 1 FROM counter);`);
    return { runtime: db, health: async () => ({ state: "ready" as const }), close: async () => db.close() };
  }
});
