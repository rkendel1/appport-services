# @appport/feltdb

Durable state in FeltDB, for an AppPort application that does not name its store. The package fulfills AppPort's contract
[`org.appport.durable-state`](https://github.com/rkendel1/appport/tree/main/conformance/contracts/durable-state-1) version 1 with a
store embedded in the host, or with a FeltDB server.

**Status: 0.1.0.** It works with `@feltdb/core` 0.29 and later (tested against 0.31.0 through AppPort Services: that suite and the packed
package run it end to end). Its own conformance suite needs `@appport/testing` 1.8, which is not published yet, so until it is the package has no
lockfile and no CI job of its own.

**You may not need it.** An application that is happy to use FeltDB directly should: `npm install @feltdb/core`. This package is for one that must
run on a store that its operator chooses.

## Use it

The application requires the contract, and calls it like any capability:

```ts
const { record } = await call("state.read", { collection: "orders", id: "o-7" });
await call("state.commit", {
  writes: [
    { collection: "orders", id: "o-7", value: { ...record.value, paid: true }, when: { version: record.version } },
    { collection: "receipts", id: "r-7", value: { order: "o-7" }, when: { absent: true } }
  ]
}, { idempotencyKey: "pay-o-7" });
```

The host is told which provider answers. With AppPort Services, that is one registration:

```ts
import { createServices } from "@appport/services";
import feltdb from "@appport/feltdb";

const services = createServices({
  /* … */
  servicePrincipal: { principalId: "service:shop" },   // needs the grant integrations.providers.start
  integrations: { providers: [{
    definition: feltdb, tenantId: "acme",
    config: { url: "https://state.example" },
    credentials: { key: "credential-ref:shop-state" }  // the key itself is in the credential custody
  }] }
});
await services.integrations.startProviders();          // says so now if the server refuses the key

await services.invoke("state.read", { input: { collection: "orders", id: "o-7" } }, { principal });
```

`integrations.providers.read` lists each installed operation with the contract it `fulfills`, so an application finds durable state
without a provider's name. Each tenant has its own records and its own idempotency keys.
`tests/durable-state-host.test.ts` in this repository runs exactly this, embedded and on a server.

With `@appport/core` alone:

```ts
import feltdb from "@appport/feltdb";

const instance = await feltdb.start({ name: "state", config: { path: "/var/lib/shop/state" }, credential: async () => null, log, signal });
const application = createApplication({ /* … */ capabilities: instantiateProvider(feltdb, instance, { name: "state", recorder }) });
```

| Configuration | |
|---|---|
| `path` | directory of an embedded store. One host process at a time has it open |
| `url`, and the credential `key` | a FeltDB server, and a key for one application on it: `feltdb provision shop` makes both. The key needs `state:read` and `state:write` |
| `namespace` | of an embedded store; default `state` |

Moving from one to the other changes this configuration, and the records are copied through the contract
([moving](https://github.com/rkendel1/appport/tree/main/conformance/contracts/durable-state-1#moving-to-another-provider)). The application is not changed.

## What it promises

All ten guarantees of the contract. What the contract leaves to a provider:

| | |
|---|---|
| Power loss | as FeltDB: [durability proof](https://github.com/rkendel1/flow_db/blob/main/docs/reference/durable-application-state/durability-proof.md) |
| How long an idempotency key is remembered | as long as the store exists |
| Limits | a commit up to 1 MiB on a server |
| An unknown outcome | the provider repeats the same transaction three times, within about two seconds, before it answers `outcome_unknown`. `verify` then settles it for good |
| One instance | one body of state for each tenant the host names (`principal.attributes.tenantId`), or one in all. Every caller granted on it sees the same records; give applications that must not share an instance and a key each |
| A server that refuses the key | the provider does not start, and the message says how to make a key. One that is down does not stop the host: calls fail until it answers |

Records are stored as `{ id, value: { … } }` in collections named `state-<collection>`, or `tenant-<hash of the tenant>-<collection>`, so the same database can hold an
application's own FeltDB collections beside them. FeltDB's queries, contracts, history and subscriptions are not
reachable through the contract: use FeltDB directly for those.

## Tests

```bash
FELTDB_SERVER_BIN=/path/to/feltdb-server npm test     # without it, the server's tests are reported as skipped
```

They run AppPort's suite for the contract over HTTP, with the host and the store killed and answers lost, on an embedded store and on a
server; and one application, written to the contract alone, on both and on SQLite (`test/sqlite.ts`, a test's store, not a product).
