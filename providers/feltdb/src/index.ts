/**
 * FeltDB as a provider of durable state (`appport.provider/2`): the contract `org.appport.durable-state` over a store embedded in
 * the host (`path`) or a FeltDB server (`url`).
 *
 * It uses FeltDB's published API only. FeltDB does not know it, and an application that uses FeltDB directly needs neither this
 * package nor AppPort. An application that requires the contract does not know FeltDB.
 */
import { createHash } from "node:crypto";
import { defineProvider, effectFailed, outcomeUnknown, providerCapability, PROVIDER_CONTRACT_V2, type ProviderCallContext, type ProviderDefinition } from "@appport/core";
import { AppPortError, claimFor, type AppPortManifest } from "@appport/protocol";
import { fromJSONSchema, s, type Infer } from "@appport/schema";
import { createFeltDB, FeltDBServiceError } from "@feltdb/core";
import published from "./contract.json" with { type: "json" };

export const FELTDB_PROVIDER_VERSION = "0.1.0";

export const feltdbConfiguration = s.object({
  path: s.optional(s.string({ minLength: 1, description: "Directory of an embedded store. One process at a time has it open. Either this or url" })),
  url: s.optional(s.string({ minLength: 1, description: "Address of a FeltDB server, e.g. https://state.example.com. Either this or path" })),
  namespace: s.optional(s.string({ minLength: 1, description: "Namespace of an embedded store. Default: state. On a server the key decides it" }))
});
export type FeltDBConfiguration = Infer<typeof feltdbConfiguration>;

type FeltDB = ReturnType<typeof createFeltDB>;

const contract = published as unknown as AppPortManifest;

/** Record values are kept whole in one field, so that no field name of an application meets one of FeltDB's own. */
interface Row { id: string; value: Record<string, unknown>; __version: number; __versionToken?: string }
/** What a commit left, for each write. A server also names the history of its versions, which a restore from a backup changes. */
interface Committed { versions?: (number | null)[]; versionTokens?: (string | null)[] }
interface Write { collection: string; id: string; value?: Record<string, unknown>; when: { absent: true } | { version: string } }
type Context = ProviderCallContext<FeltDB>;

/** A host with tenants says whose call it is (`attributes.tenantId`). Each tenant has its own records and its own keys. */
const tenantOf = (context: Context) => {
  const tenant = (context.principal?.attributes as { tenantId?: unknown } | undefined)?.tenantId;
  return typeof tenant === "string" && tenant ? tenant : undefined;
};
const digest = (text: string) => createHash("sha256").update(text).digest("hex");
function collectionOf(name: string, context: Context): string {
  const tenant = tenantOf(context);
  return `${tenant === undefined ? "state" : `tenant-${digest(tenant).slice(0, 32)}`}-${name}`;
}
/** Where `verify` leaves its marks. No collection of the contract can have this name. */
const SETTLED = "settled";
const view = (row: Row | null | undefined) => (row ? { id: row.id, version: row.__versionToken ?? String(row.__version), value: row.value } : null);
/** A version as this provider gives it: a number, and for a server the history that the number belongs to. */
const VERSION = /^(fv1:[0-9a-f]{32}:)?([1-9]\d{0,15})$/;

/** The same key of the same caller is the same transaction, in every session, process and host. */
function transactionIdOf(context: Context): string {
  const operation = [context.principal?.id ?? "", context.capability.name, context.capability.version, context.idempotencyKey ?? "", tenantOf(context)];
  return `appport-${digest(JSON.stringify(operation.filter((part) => part !== undefined)))}`;
}

/**
 * Codes of FeltDB that leave open whether the transaction was committed. Every other one says that it was not. A server that is
 * away or turns requests away says so of this request only, which may repeat one that it committed before the answer was lost.
 */
const OPEN = new Set(["COMMIT_OUTCOME_UNKNOWN", "DURABILITY_FAILURE", "TRANSACTION_FAILED", "SERVICE_UNAVAILABLE", "SERVICE_OVERLOADED"]);
const RETRY_AFTER_MS = [100, 400, 1500];
const codeOf = (error: unknown) => (error instanceof FeltDBServiceError ? String(error.code) : undefined);

function refused(error: unknown, context: Context): unknown {
  const code = codeOf(error);
  if (code === undefined || OPEN.has(code)) return error;
  if (code === "PRECONDITION_FAILED") {
    const failure = (error as { failure?: { collection?: string; id?: string } }).failure;
    return effectFailed("CONFLICT", "A record is not as its write expects.", { reason: "VERSION_MISMATCH", ...(failure?.collection ? { collection: failure.collection.slice(collectionOf("", context).length), id: failure.id ?? "" } : {}) });
  }
  if (code === "IDEMPOTENCY_CONFLICT") return effectFailed("CONFLICT", "This idempotency key named other writes.", { reason: "IDEMPOTENCY_KEY_REUSED" });
  return effectFailed("INTERNAL_ERROR", `The store refused the commit and wrote nothing (${code}).`, { reason: "STATE_REFUSED", code });
}

async function commit({ writes }: { writes: Write[] }, context: Context) {
  const named = writes.map((write) => `${write.collection}/${write.id}`);
  const twice = named.find((name, i) => named.indexOf(name) !== i);
  if (twice) throw new AppPortError("INVALID_REQUEST", `The commit names ${twice} more than once.`);
  // An embedded store has one history and does not name it, so a version that names one was given by another store.
  const foreign = writes.find((write) => "version" in write.when && (!VERSION.test(write.when.version) || (write.when.version.startsWith("fv1:") && context.provider.runtime.capabilities().durability !== "remote-authority")));
  if (foreign) throw new AppPortError("CONFLICT", "A record is not as its write expects.", { details: { reason: "VERSION_MISMATCH", collection: foreign.collection, id: foreign.id } });

  const transactionId = transactionIdOf(context);
  const operations = writes.map((write) => ({
    collection: collectionOf(write.collection, context),
    id: write.id,
    ...(write.value ? { value: { value: write.value } } : {}),
    ...("version" in write.when ? { ifVersion: write.when.version.startsWith("fv1:") ? write.when.version : Number(write.when.version) } : { requireAbsent: true })
  }));
  await context.effect.begin({ transactionId });
  let committed: Committed;
  for (let attempt = 0; ; attempt += 1) {
    try {
      committed = (await context.provider.runtime.transaction({ transactionId, operations })) as Committed;
      break;
    } catch (error) {
      // An open outcome is settled by the same transaction again: FeltDB commits it once and then answers for the first.
      if (!OPEN.has(codeOf(error) ?? "")) throw refused(error, context);
      if (attempt === RETRY_AFTER_MS.length) throw outcomeUnknown("The store did not say whether it made the commit.", { transactionId });
      await new Promise((resolve) => setTimeout(resolve, RETRY_AFTER_MS[attempt]));
    }
  }
  return {
    versions: writes.map((write, i) => ({ collection: write.collection, id: write.id, version: write.value ? versionAfter(write, committed, i) : null }))
  };
}

/**
 * The version a write gave its record. FeltDB tells a repeat the versions that the records still have, and none once a record was
 * written since. A replacement's then follows from the one it named. A created record's fits nothing any more, and neither does this.
 */
function versionAfter(write: Write, { versions, versionTokens }: Committed, i: number): string {
  const known = versionTokens?.[i] ?? versions?.[i];
  if (known !== undefined && known !== null) return String(known);
  const [, history = "", replaced] = ("version" in write.when && VERSION.exec(write.when.version)) || [];
  return replaced ? `${history}${Number(replaced) + 1}` : "superseded";
}

/**
 * Settles a commit whose outcome stayed open, for good: one transaction id names one set of writes. A mark is sent under the
 * same id. FeltDB refuses it if the commit was made. If it accepts it, the commit was not made and no longer can be.
 */
async function verify(transactionId: string, db: FeltDB) {
  try {
    await db.transaction({ transactionId, operations: [{ collection: SETTLED, id: transactionId, value: { committed: false }, requireAbsent: true }] });
    return { outcome: "failed" as const, evidence: { transactionId, committed: false } };
  } catch (error) {
    if (codeOf(error) === "IDEMPOTENCY_CONFLICT") return { outcome: "succeeded" as const, evidence: { transactionId, committed: true } };
    return { outcome: "unknown" as const, reason: `the store did not answer (${codeOf(error) ?? "unreachable"})` };
  }
}

function capability(name: string, options: object) {
  const { inputSchema, outputSchema, ...definition } = contract.capabilities.find((entry) => entry.name === name)!.definitions![0]! as never as { inputSchema: never; outputSchema: never; version: number; effect: "observation" | "consequential"; authorization: string[]; description: string };
  return providerCapability<FeltDB, never, never>({
    name,
    version: definition.version,
    description: definition.description,
    effect: definition.effect,
    authorization: definition.authorization,
    input: fromJSONSchema(inputSchema),
    output: fromJSONSchema(outputSchema),
    fulfills: [claimFor(contract, name, 1)],
    ...options
  } as never);
}

export const feltdb: ProviderDefinition<FeltDBConfiguration, FeltDB> = defineProvider<FeltDBConfiguration, FeltDB>({
  id: "feltdb",
  version: FELTDB_PROVIDER_VERSION,
  contract: PROVIDER_CONTRACT_V2,
  description: "Durable state in FeltDB: a store embedded in the host, or a FeltDB server.",
  display: { name: "FeltDB", icon: "feltdb.svg", docs: "https://github.com/rkendel1/feltdb", category: "data" },
  configuration: feltdbConfiguration,
  credentials: [{ id: "key", description: "Key of the FeltDB server, with state:read and state:write. An embedded store needs none", required: false }],
  capabilities: [
    capability("state.read", {
      handler: async ({ collection, id }: { collection: string; id: string }, context: Context) => ({ record: view((await context.provider.runtime.collection(collectionOf(collection, context)).get(id)) as Row | null) })
    }),
    capability("state.query", {
      handler: async ({ collection, limit, after }: { collection: string; limit: number; after?: string }, context: Context) => {
        const page = await context.provider.runtime.query<Row>({ collection: collectionOf(collection, context), limit, ...(after ? { cursor: after } : {}) });
        return { records: page.records.map(view), ...(page.nextCursor ? { next: page.nextCursor } : {}) };
      }
    }),
    capability("state.commit", {
      handler: commit,
      idempotency: { required: true },
      integration: (contract.attributes!["appport.integration/1"] as { capabilities: Record<string, object> }).capabilities["state.commit@1"],
      verify: (call: { detail: { transactionId: string } }, { runtime }: { runtime: FeltDB }) => verify(call.detail.transactionId, runtime)
    })
  ],
  async start({ config, credential, log }) {
    const { path, url } = config ?? {};
    if (!path === !url) throw new TypeError("Give the FeltDB provider either path, for an embedded store, or url, for a server");
    const namespace = config.namespace ?? "state";
    const token = url ? await credential("key") : null;
    const db = url ? createFeltDB({ server: { url, ...(token ? { token } : {}) }, namespace }) : createFeltDB({ path: path!, namespace });
    const health = async () => {
      try {
        await db.collection(SETTLED).get("health");
        return { state: "ready" as const };
      } catch (error) {
        return { state: "failed" as const, detail: codeOf(error) ?? "the store did not answer" };
      }
    };
    if (url) {
      const { state, detail } = await health();
      if (detail === "AUTHENTICATION_REQUIRED" || detail === "FORBIDDEN") {
        await db.close();
        const problem = `The FeltDB server at ${url} ${token ? "refused the credential" : "requires the credential"} "key" (${detail}). Make a key with: feltdb provision <name> --url ${url}`;
        log.error(problem);
        throw new Error(problem);
      }
      // A server that is down now is asked again by every call: the host starts, and works once the server does.
      if (state === "failed") log.warn(`The FeltDB server at ${url} does not answer yet (${detail}).`);
    }
    return {
      runtime: db,
      health,
      close: () => db.close()
    };
  }
});
export default feltdb;
