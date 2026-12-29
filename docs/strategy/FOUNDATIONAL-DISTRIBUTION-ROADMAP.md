# Foundational distribution roadmap: AppPort and FeltDB

**Date:** 2026-12-29 (UTC). **Status:** research and recommendation. No upstream issue, PR or maintainer contact has
been made. Every upstream action below needs owner authorization first.

**Why this file lives here.** `appport-services` already depends on both AppPort and FeltDB. The AppPort protocol
repository's `scripts/check-boundary.mjs` forbids naming FeltDB in any file outside
`docs/architecture/communication-fabric`, so a document that assesses both cannot live there.

**Labels.** *Implemented* (code and tests exist), *Incomplete*, *Missing*, *Unverified*. **Fact** means we read it in
source or a registry. **Inference** means our judgement. Download counts are npm `api.npmjs.org` or pypistats weekly
figures for 2026-12-21..27 unless noted. deps.dev dependents counts are per version.

**Research method.** We read the three internal repositories at the commits below. We shallow-cloned 45 external
repositories and inspected their source read-only (SHAs in §4). We pulled registry and download data, and used web
search for maintainer statements. GitHub's API and HTML pages were blocked (403) from the research environment. So
issue and PR evidence comes from in-repository SEPs, roadmaps, CONTRIBUTING files and web search, not from GitHub issue
listings. Some acceptance claims are less certain because of this, and they are marked.

| Repository | Commit inspected |
|---|---|
| rkendel1/appport (protocol, **private**) | `b4f2e4a73af07ca53ad9d5f2a4db5e4f9a5c4aa7` |
| rkendel1/appport-services | `1f6ea86409dcb2539c824cc1a0ca207ddc458d9c` |
| rkendel1/flow_db (FeltDB) | `c5840a1a199bc5fb8733502d7f1b1df6a420160a` |

---

## 1. Executive thesis

**Our differentiation is in semantics, not runtimes.** AppPort's distinctive, tested ideas are:

- an operation outcome can be **unknown**, and an unknown outcome must not be retried blindly;
- idempotency keys are **enforced by the server**, bound to the caller, the operation and the canonical input;
- a lost outcome is **reconciled** by asking, not by retrying.

FeltDB's one genuinely differentiated primitive is the same idea applied to state. A **transaction identity is bound
to its payload**: a retry returns the original result marked as a verified duplicate, a different payload under the
same id is a conflict, and a lost answer is reported as an unknown commit outcome. This behaves the same way in the
browser, in Node and on the server.

**The ecosystem's most-used agent protocol names this exact problem and leaves it unsolved.** The MCP draft
specification says: *"If the response to a `tools/call` request is lost, the tool may already have run, and calling it
again can repeat its effects."* Its only answer is `idempotentHint`, a property claim that no SDK reads
(`modelcontextprotocol/modelcontextprotocol@dcf4f11c`, `docs/specification/draft/server/tools.mdx:174`). MCP once
designed client-generated task IDs specifically so a client could retry safely
(`seps/1686-tasks.md` L851-860). The 2025-11-25 specification reversed that. The Final Tasks extension
(`seps/2663-tasks-extension.md` L41) keeps server-generated IDs, so a lost `CreateTaskResult` cannot be recovered.
Nobody currently owns this gap: there is no SEP, no working-group item and no SDK feature.

**The thesis.** The highest realistic distribution layer is a **standard** layer: *idempotent, outcome-truthful
operation calls* contributed to MCP as an extension. Then every MCP SDK user (about 100M/week on npm and about
106M/week on PyPI) gets it without knowing AppPort, FeltDB or Boundry exist. The AppPort protocol is not the thing to
distribute. Its semantics are, expressed in MCP's own terms, proven by a small neutral package and a conformance
scenario.

**FeltDB's realistic ceiling is lower: infrastructure-class adapters.** These are optional durable backends behind
persistence interfaces that already demand conditional or idempotent writes, such as OpenAI Agents JS
transaction-aware sessions, Mastra workflow storage and Vercel Workflow Worlds. That ceiling holds only after FeltDB
ships a slim, storage-only package. FeltDB is not a credible foundational dependency today:

- version CAS and conditional transactions are commodity features; SQLite, Postgres and FoundationDB are better proven;
- `@feltdb/core` is 16.3 MB unpacked and requires Node ≥ 24;
- the WASM build cannot hold state;
- there is no Python binding.

**What is true today, without softening.** Neither product has a measurable external distribution surface:

- `@appport/*` packages get about 0.5k to 2.2k downloads a week each, with no third-party dependents found;
- the AppPort specification repository is private, with 0 stars;
- `@feltdb/core` gets 2,533 downloads a week;
- the AppPort agent-effectiveness benchmark (336 trials) came out **unresolved**
  (`appport/benchmarks/agent-effectiveness/README.md:170-180`);
- every upstream integration so far (Cua, Activepieces, the four brownfield applications) sits unsubmitted in our own
  forks or packages.

This roadmap starts from that reality.

---

## 2. Distribution-chain architecture

```
Layer 5  Standards        MCP spec + extensions, IETF Idempotency-Key, OTel semconv, OpenAPI/Arazzo, A2A
            │  adopted by independent implementations
Layer 4  Foundational SDKs  @modelcontextprotocol/sdk (TS, v1 + v2 split), `mcp` (Py), OTel SDKs, A2A SDKs
            │  transitive: every framework adapter and app depends on these
Layer 3  Frameworks/adapters  FastMCP, mcp-handler, @hono/mcp, @nestjs/mcp, @orpc/mcp, fastapi-mcp, Mastra,
            │                 OpenAI Agents SDK, LangGraph, Vercel Workflow
Layer 2  Applications       every MCP server, agent app and workflow
Layer 1  Products           AppPort runtime, AppPort Services, FeltDB, FeltKit (consumers, not the chain)
```

Where each product can enter:

| Product asset | Best entry layer | Mechanism | Boundry installed by beneficiary? |
|---|---|---|---|
| AppPort outcome and idempotency semantics | **5** (MCP extension), proven at **4** (SDK extension package) | Standard adoption, then native adoption in SDKs | **No** |
| AppPort effect derivation (method semantics to hints) | **3** (FastMCP OpenAPI provider) | Native contribution to a framework | **No** |
| AppPort outcome observability | **5** (OTel GenAI semconv), emitted natively at **4** (the TS SDK already emits OTel) | Standard, then transitive emission | **No** |
| FeltDB payload-bound transaction identity | **5**, as test vectors shared with the MCP proposal (no FeltDB dependency) | Standard input | **No** |
| FeltDB embedded engine | **3** (agent and workflow persistence slots) | Direct adoption of an optional adapter | **Yes** (the adapter and `@feltdb/*`) |

The rule that follows: **AppPort's distribution comes from giving its semantics away; FeltDB's comes from being the
best-tested backend for those semantics.** The two meet at the conformance vectors, not through package dependencies.

---

## 3. Current capability inventory, grounded in source

### 3.1 AppPort (`rkendel1/appport@b4f2e4a`, `rkendel1/appport-services@1f6ea86`)

| Capability | Status | Evidence |
|---|---|---|
| Wire protocol `appport/1`: request/response/event/subscribe/stream envelopes, 17 error codes plus `vendor.CODE` | Implemented | `spec/appport-1.0.md`, `spec/schemas/envelope.schema.json` |
| Capability descriptor: `inputSchema`, `outputSchema`, `authorization`, `effect` (observation/consequential; absent means "not stated", never safe), `idempotency`, `concurrency`, `timeoutMs`, `emits` | Implemented | `spec/schemas/manifest.schema.json` |
| Integration descriptor `appport.integration/1`: `effects[]`, `preconditions[]`, `failures[{code, retry: safe/unsafe/after-verification, effect: none/possible/unknown}]`, `verify[]` read-back | Implemented as declarations; nothing enforces them (spec line 1047) | spec §15; `verification-evidence.schema.json` |
| Outcome classification `succeeded/rejected/failed/unknown`; unknown must not be repeated blindly | **Implemented** | `packages/protocol/src/invocation.ts:263`; `packages/core/test/outcome-classification.test.ts` |
| Handler-reported unknown outcome (`outcomeUnknown()`), never re-run | **Implemented** | `packages/core/src/providers.ts:396`; `handler-outcome-unknown.test.ts` |
| Transport tags a connection that broke after send as `EFFECT_OUTCOME_UNKNOWN` | Implemented | `RELEASE_NOTES.md` |
| Idempotency key bound to (principal or session, capability@version, canonical input); `IDEMPOTENCY_KEY_REUSED`, `IDEMPOTENCY_OUTCOME_UNKNOWN` (in-progress claim), `IDEMPOTENCY_KEY_UNSUPPORTED`; replay re-checks authorization | **Implemented** | spec §13.1; `idempotency-binding.test.ts`, `idempotency-claims.test.ts` |
| Reconciliation `appport.invocation.status@1` returning `succeeded/failed/unknown/in_progress/unrecorded` plus settlement | **Implemented** | `packages/core/src/reconciliation.ts:70` |
| Direction-aware manifest compatibility classification | Implemented | `packages/protocol/src/compatibility.ts:436` |
| Discovery `/.well-known/appport` with digests; `reference-verified` is explicitly **not** trust | Implemented | `packages/client/src/public-discovery.ts:94` |
| Independent client (no AppPort imports) and independent stdlib Python server | Implemented (Python: 10 and 17 tests run and passing) | `spec/test/independent-client.test.ts` |
| Language-neutral wire vectors for idempotency and reconciliation | **Missing** | none under `conformance/` |
| HTTP conformance kit | **Incomplete, orphaned**: no runner; `npx appport conformance` does not exist in this repo | `conformance/appport-1/*.ts` |
| Store-neutral durable-state contract `org.appport.durable-state` v1 | Implemented, **unreleased** | `conformance/contracts/durable-state-1/` |
| Mapping to MCP | **Incomplete**: semantics go only into `_meta["dev.appport/*"]`; **no standard `annotations` are emitted**, by decision | `packages/mcp`, `docs/architecture/canonical-published-contract.md:28` |
| MCP to AppPort import | Missing | — |
| Schema drift: `invocation` is implemented (`packages/protocol/src/validate.ts:139`), but the request schema has `additionalProperties:false` and no `invocation` property | **Defect** | `spec/schemas/envelope.schema.json` |
| OTel, CloudEvents, OpenAPI and Standard Webhooks alignment | Missing | — |

Packaging facts:

- `@appport/protocol` has zero dependencies and no `node:` imports. It is the only plausible transitive dependency,
  but it requires `engines.node >= 24` and bundles unrelated contracts.
- `@appport/mcp` 1.5.7 depends on `@modelcontextprotocol/sdk ^1.32.3`, while the v2 split packages are at 2.6.0.
- `@appport/services` 0.28.0 has a required peer dependency on `@feltdb/core`, so it is a product, not infrastructure.

What generic MCP clients lose:

- A stock MCP client sees AppPort's unknown outcome only as `isError`.
- The Cua assessment infers, without testing, that harness agents cannot set `_meta`
  (`integrations/cua/CUA-INTEGRATION-ASSESSMENT.md:45-47`).
- **Design consequence:** an idempotency key must be generated and reused by the client SDK's retry layer, not by the
  model. That is also exactly where transitive distribution happens.

### 3.2 FeltDB (`rkendel1/flow_db@c5840a1`)

| Capability | Status | Evidence |
|---|---|---|
| Embedded engines (memory, Node file, IndexedDB) | Implemented. They are **pure TypeScript**, not the Rust core; shared conformance tests keep them equal | `packages/core/src/file-db.ts`, `file-journal.ts`, `embedded-transaction.ts` |
| Rust engine (server and Rust users); records held by location in the log, 387 B per record | Implemented | `crates/feltdb/src/row_store.rs`, D-021, FDB-0043 |
| Versioned records; `expectedVersion`/`updateIfVersion`; `requireAbsent`/`putIfAbsent` | Implemented (commodity) | `docs/reference/public-api.md` |
| `db.transaction(tx => …, {transactionId})`, multi-record and all-or-nothing | Implemented | `embedded-transaction.ts` |
| **Payload-bound transaction id** (`txd1`, SHA-256 over the canonical request): verified duplicate, `IDEMPOTENCY_CONFLICT`, `COMMIT_OUTCOME_UNKNOWN`; same on memory, file, IndexedDB (across tabs) and server | **Implemented; the differentiator** | probed against published 0.29.0 |
| Bounded queries (limit 1–1000, keyset cursors, honest scan plan) | Implemented | `embedded-query.ts` |
| Read-basis fences, `onCommit`, TTL (memory and file only), last-writer-wins replication, agent state | Experimental | `docs/reference/agent-state.md` (the TypeScript API does not match its own Rust contract) |
| Durable, resumable change feed | Server only (SSE `/v1/events`, replay); embedded `subscribe` is in-process and whole-collection | — |
| WASM with state | **Missing**: `open()` fails on wasm32 ("Unsupported (corrected)") | `docs/reference/public-api.md:538`, `e2e/wasm-governed-state-unsupported.test.mjs` |
| Native Node binding to the Rust core | Missing (HTTP or Unix socket only) | — |
| Python package | Missing (PyPI `feltdb` returns 404) | — |
| Rust plain writes synced by default | **No**: `DurabilityMode::Flushed` by default (`lib.rs:2325`); only transactions sync | — |
| Power-loss durability | Simulated only, "unproven on hardware" | `public-docs/guarantees.md` |
| Slim storage-only package | **Missing**. `@feltdb/core` 0.29.0 is 3.9 MB packed and 16.3 MB unpacked across 836 files, bundles Studio, Rust sources and two 2.8 MB `.wasm` files, and has React peer dependencies | npm tarball |
| One id rule | **Defect**: `collection.insert` accepts any id, but `db.transaction` refuses ids outside `/^[A-Za-z0-9._-]{1,128}$/` | `embedded-transaction.ts:219,256` |
| Coupling to AppPort, FeltKit or AppBoundry | None in code; `.flow` contract optional; plain key-value use takes 3 lines | probed |

FeltDB registry facts:

- **npm:** `@feltdb/core` 0.29.0, MIT, 2,533 downloads a week.
- **crates.io:** `feltdb` 0.10.0 is published while the repository is at 0.15.0; 821 downloads all-time.

---

## 4. Ecosystem map of foundational projects

**External commits inspected** (shallow clones, read-only):

| Group | Repositories |
|---|---|
| MCP | `mcp-spec@dcf4f11c`, `typescript-sdk@09a097de`, `python-sdk@528341bd`, `conformance@540e9bdc`, `experimental-ext-tool-annotations@eb074fab`, `ext-tasks@09781e83`, `experimental-ext-interceptors@5ce90487` |
| Frameworks and MCP adapters | `fastmcp@19e012a3`, `fastapi_mcp@e5cad13c` (stale since 2025-08), `django-mcp-server@0599c7d4`, `mcp-handler@42c523f5`, `next-devtools-mcp@1b212fcf`, `honojs/middleware@d2a012cf`, `orpc@2b2e28cf`, `trpc@31f6bb68`, `MCP-Nest@90ad441a`, `nuxt mcp-toolkit@3b42aad3`, `cloudflare/agents@1e22659a` |
| Idempotency | `powertools-lambda-typescript@35b5afb4`, `powertools-lambda-python@64b8717b`, `node-idempotency@ae06ead8` |
| Standards | `a2a@bdd9c9ed`, `cloudevents/spec@71ff3feb`, `otel semantic-conventions@0fcbe98e`, `semantic-conventions-genai@56cac97c`, `standard-schema@d1bedc0b`, `Arazzo@8913ee88`, `Overlay@be39b560`, `OpenAPI@4f86429f`, `agentskills@83021e2b`, `component-model@5a1a972d` |
| Agent runtimes and state | `openai-agents-js@149ddfeb`, `openai-agents-python@1df99d59`, `langgraphjs@d9a3fb11`, `langgraph@b7924123`, `mastra@ab751b51`, `vercel/workflow@0fdeb51b`, `automerge-repo@dfef23b8`, `rxdb@6f329d88`, `tinybase@540cd407`, `unstorage@5781aae9`, `keyv@8c520950`, `bullmq@9ef67b84`, `pg-boss@6d6e49e5` |

**Ecosystem map by layer:**

| Layer | Project | Weekly reach | Who owns what is relevant here |
|---|---|---|---|
| Standard | MCP specification | via SDKs below | Tasks & Events WG (tasks), Tool Annotations IG (effect classes), Interceptors WG, Server Cards (SEP-2127) |
| Foundational SDK | `@modelcontextprotocol/sdk` | 101.7M npm; 102,018 dependents; v2 core 53M, server 45M, client 26M | Small maintainer team; issue before any feature PR |
| Foundational SDK | `mcp` (Python) | 105.9M PyPI; 28,828 dependents | Outside PRs auto-closed unless a maintainer assigned the issue |
| Standard and SDK | OpenTelemetry semconv | 143M npm, 78M PyPI | GenAI conventions moved to `semantic-conventions-genai` |
| Standard | IETF `draft-ietf-httpapi-idempotency-key-header` | n/a | rev 09 (2026-11-21), WG document, not yet at the IESG |
| Standard | A2A | 7.4M npm, 3.3M PyPI | Linux Foundation project |
| Standard | Standard Schema | 200M npm; about 116k dependents | Model of "tiny interface, transitive adoption" |
| Framework | FastMCP | 36.7M PyPI | PrefectHQ; enhancements need a maintainer-approved design |
| Framework | Vercel `mcp-handler` | 2.03M | Vercel |
| Framework | Cloudflare `agents` | 3.55M | Cloudflare (storage hardwired to Durable Objects SQL) |
| Agent runtime | `@openai/agents-core` | 2.45M npm (`openai-agents` 3.64M PyPI) | OpenAI; **no PRs from non-collaborators** |
| Agent runtime | `@mastra/core` | 3.67M | Mastra; 19 storage adapters in its monorepo |
| Agent runtime | `@langchain/langgraph` | 4.8M npm, 13.5M PyPI | LangChain; checkpoint conformance suites exist |
| Workflow | Vercel Workflow | 2.8M (world-local 3.3M) | Vercel; open World manifest, 21 community Worlds |
| Idempotency | AWS Powertools idempotency | 148k (TS) | AWS; Lambda-shaped `BasePersistenceLayer` |
| KV | keyv / unstorage | 232.8M / 30.1M | Last-write-wins; no CAS in the interface |

Runtimes and build tools (Node, Deno, Bun, Vite, esbuild, webpack, Turborepo and others) were investigated:

- **Runtimes:** no runtime has, or proposes, a native agent or tool-operation API. Node's `--permission` and Deno's
  permissions sandbox the process, not application operations.
- **Build tools:** a build-time capability manifest would contradict MCP's deliberate exclusion of tools from static
  Server Cards (SEP-2127 L113/L148, "primitive exclusion as a safety property"). **No credible contribution exists at
  the runtime or build-tool layer** (rejections in §14).

---

## 5. Candidate opportunities (42)

Classes: **F** Foundational, **I** Infrastructure, **Fw** Framework, **P** Platform, **Int** Integration,
**D** Distribution. Product: **A** AppPort, **DB** FeltDB.

| # | Candidate | Product | Class | Gap verified? |
|---|---|---|---|---|
| 1 | MCP extension: idempotent `tools/call` (client key in `_meta`, server dedupe, replay, in-flight and mismatch errors, capability flag) | A | F | Yes: `tools.mdx:174`, no field in `schema/draft/schema.ts`, no SEP |
| 2 | Neutral TS package implementing #1 on SDK v2's `ServerExtension` (`packages/server/src/server/extension.ts`) and a client retry helper | A | I | Yes: the extension API exists; no idempotency extension |
| 3 | Python equivalent of #2 on `src/mcp/server/_middleware.py` | A | I | Yes |
| 4 | MCP conformance scenario: lost response and retry semantics for existing Tasks MUSTs (durable create, `tasks/get` and cancel idempotency) | A | F | Partly: `src/seps/sep-2663.yaml` has about 20 checks; coverage must be diffed |
| 5 | Tool Annotations IG scheme: retry safety and accepted idempotency key, dedupe window (definition-level) | A | F | Yes: `schemes/index.md` invites it; no scheme covers it |
| 6 | Response-level outcome certainty (`settled` vs `unknown`) in the IG or as a `_meta` key | A | F | Yes: only `isError` today |
| 7 | MCP Tasks: recover a lost `CreateTaskResult` (revisit SEP-1686's client-ID rationale) | A | F | Yes: reversal documented; why is **Unverified** |
| 8 | OTel GenAI semconv: MCP tool-call outcome certainty and idempotency attributes | A | F | Yes: MCP has only `mcp.method.name`, `mcp.session.id`, `mcp.resource.uri`, `mcp.protocol.version` |
| 9 | OTel: MCP task attributes (parity with `a2a.task.id` and `a2a.task.state`) | A | F | Yes |
| 10 | IETF Idempotency-Key draft: comment on indeterminate-outcome resolution and discovery | A | F | Yes: the draft defines neither |
| 11 | OAI extension registry: vendor-neutral `x-idempotency` (accepted, required, window) | A | I | Yes: 37 registry entries, none for idempotency; only Fern's paid extension |
| 12 | Arazzo: clarify that `retry` must respect idempotency | A | F | Yes: `retry` plus 1.1.0 step `timeout` ignore it |
| 13 | A2A: define the duplicate-`messageId` response (§3.3.1 "MAY be idempotent") | A | F | Yes |
| 14 | A2A: `AgentSkill` effect metadata | A | F | Weak: effect classes are owned in MCP |
| 15 | FastMCP `OpenAPIProvider`: infer MCP hints from RFC 9110 method semantics | A | Fw | **Yes**: `routing.py:81` maps every route to TOOL with no hints |
| 16 | fastapi_mcp: same inference | A | Fw | Yes; repository stale since 2025-08 |
| 17 | django-mcp-server: emit annotations at all | A | Fw | Yes |
| 18 | Neutral `Idempotency-Key` HTTP core (JS) plus Hono, Fastify and Express middleware | A | I | Yes: fragmented, largest 33k a week |
| 19 | Python ASGI idempotency core | A | I | Yes: `fastapi-idempotency` 3.4k a week |
| 20 | Powertools: non-Lambda persistence layer | A | P | Weak: reach outside Lambda is limited |
| 21 | AppPort protocol as a competing standalone standard | A | F | Reject |
| 22 | Build-time capability manifest (unplugin to `/.well-known`) | A | D | Reject: contradicts SEP-2127 |
| 23 | Another framework-to-MCP adapter | A | Fw | Reject: owned everywhere |
| 24 | Runtime-native capability API (Node, Deno, Bun) | A | F | Reject: no hook, no interest |
| 25 | CloudEvents outcome extension | A | F | Reject: wrong layer |
| 26 | WIT/component-model effect annotations | A | F | Reject: only `@since`/`@unstable`/`@deprecated` exist |
| 27 | Agent Skills manifest fields | A | D | Reject: skills are instructions |
| 28 | Home Assistant `mcp_server`: MCP subscriptions and events | A | P | Plausible (our own HA analysis); not re-inspected in this pass |
| 29 | `@appport/mcp`: emit standard MCP annotations alongside `_meta` | A | Int | Yes: deliberately absent today |
| 30 | Publish the AppPort spec repository publicly; language-neutral idempotency and outcome vectors | A | I | Yes (prerequisite) |
| 31 | FeltDB: durable `SessionHistoryTransactionAwareSession` for OpenAI Agents JS | DB | P | **Yes**: only `MemorySession` implements it (`memorySession.ts:115`); the runner throws without it (`sessionPersistence.ts:3369-3372`) |
| 32 | OpenAI Agents JS: issue asking for a backend-neutral conformance helper for transaction-aware sessions | DB | I | Yes; PRs closed to outsiders |
| 33 | FeltDB: Mastra workflows and memory storage (run fencing, step guards, `expectedVersion`) | DB | P | Yes: `storage/run-fencing.ts`, `domains/workflows/base.ts` |
| 34 | FeltDB: Vercel Workflow World | DB | P | Yes: `packages/world/src/interfaces.ts:1107`; open manifest |
| 35 | FeltDB: LangGraph JS checkpointer | DB | P | Fits, but no semantic edge (`INSERT OR IGNORE` suffices) |
| 36 | FeltDB: LangGraph Python checkpointer | DB | P | Blocked: no Python binding |
| 37 | FeltDB: Automerge subduction storage adapter (`compareAndSwap`, `saveBatch`) | DB | P | Fits; small audience (783 a week) |
| 38 | FeltDB: RxDB storage | DB | P | Reject: needs a Mango query engine; ecosystem storages are paid |
| 39 | FeltDB: unstorage or keyv driver | DB | Int | Reject: last-write-wins API hides every differentiator |
| 40 | FeltDB: Prisma, Drizzle or Kysely driver | DB | Int | Reject: SQL-dialect-bound |
| 41 | FeltDB: backend for the #18 idempotency core (atomic set-if-absent plus stored result) | DB | I | Fits; depends on #18 existing |
| 42 | FeltDB's payload-bound transaction outcome table contributed as test vectors to #1 and #4 | DB→A | F | Yes; no FeltDB dependency is created |

Also considered and not inspected in this pass:

- **Kestra.** The brief says it was investigated before, but no Kestra material exists in any of the three
  repositories. It is a Java plugin system, so Integration class.
- **Activepieces piece.** Published as `@appport/piece-appport` 0.1.0; Activepieces has paused unsolicited PRs.
- **Cua docs guide.** Drafted, not submitted.

All three are Integration or Distribution class, and below the line.

---

## 6. The 200-version exploration

We took the five strongest problem spaces and crossed each with **8 adoption mechanisms** and **5 host targets**.
That gives 5 × 8 × 5 = **200 variants**, each differing in adoption mechanism, abstraction boundary or distribution
path. Each cell is a verdict:

- **K**: keep and sequence now.
- **L**: keep, later; it depends on an earlier K.
- **O**: owned by someone else, so it would be duplication.
- **C**: the contribution channel is closed to us.
- **R**: reach is too small for the cost.
- **F**: poor technical fit.
- **N**: no such extension point exists.
- **X**: contradicts maintainer guidance.

Mechanisms:

| Code | Mechanism |
|---|---|
| m1 | Core contribution |
| m2 | Upstream SDK extension or middleware |
| m3 | Standard or specification text |
| m4 | Independent package |
| m5 | Conformance tests or vectors |
| m6 | Provider or adapter implementation |
| m7 | Compatibility layer |
| m8 | Cross-language implementation |

### P1. Idempotent operation calls

Hosts: H1 MCP spec, H2 MCP TS SDK, H3 MCP Python SDK, H4 HTTP (IETF and frameworks), H5 A2A.

| | H1 | H2 | H3 | H4 | H5 |
|---|---|---|---|---|---|
| m1 | L (after IG/WG) | L (after SEP) | C (assigned issues only) | O (frameworks defer to third parties) | L |
| m2 | N | **K** (`ServerExtension`) | L | R | R |
| m3 | **K** (`_meta` scheme, then ext repo) | N | N | K (comment on the draft) | K (small clarification) |
| m4 | N | **K** (neutral npm package) | L | K (#18) | R |
| m5 | **K** (conformance scenario) | K | K | L | R |
| m6 | N | F | F | R | R |
| m7 | N | K (an AppPort `_meta` key aliased to the neutral key) | L | F | F |
| m8 | N | N | **K** (Python port proves it is language-neutral) | L | R |

### P2. Truthful outcomes and reconciliation

Hosts: H1 MCP spec, H2 OTel GenAI semconv, H3 A2A, H4 OpenAPI/Arazzo, H5 agent runtimes (OpenAI Agents, LangGraph).

| | H1 | H2 | H3 | H4 | H5 |
|---|---|---|---|---|---|
| m1 | L | N | L | N | C (OpenAI) / F (LangGraph has its own retries) |
| m2 | L | N | R | N | C |
| m3 | **K** (response `_meta` certainty) | **K** (attributes) | X (`UNSPECIFIED` is a proto default; revisit later) | K (Arazzo retry clarification) | N |
| m4 | L | N | R | R | F |
| m5 | K | K (Weaver checks) | R | R | C |
| m6 | N | L (emit in SDK OTel code, `openTelemetry.ts`) | N | N | N |
| m7 | N | F | F | F | F |
| m8 | N | L (Python `_otel.py`) | N | N | N |

### P3. Effect semantics derivation

Hosts: H1 FastMCP, H2 fastapi_mcp, H3 django-mcp-server, H4 oRPC/tRPC, H5 Tool Annotations IG.

| | H1 | H2 | H3 | H4 | H5 |
|---|---|---|---|---|---|
| m1 | **K** (issue then PR; `routing.py:81`) | R (stale) | K (small) | O (oRPC `registrar.ts:97-102` does it already) | N |
| m2 | N | N | N | O | N |
| m3 | N | N | N | N | O (action-metadata `outcome` already exists) |
| m4 | X (FastMCP says integrations belong in separate packages, but this is core behaviour) | R | R | O | N |
| m5 | K (tests in the PR) | R | K | O | K (reference implementation the IG asks for) |
| m6 | N | N | N | N | K |
| m7 | N | N | N | N | N |
| m8 | L (FastMCP TS) | N | N | O | N |

### P4. Durable agent and workflow state (FeltDB)

Hosts: H1 OpenAI Agents JS, H2 Mastra, H3 Vercel Workflow, H4 LangGraph JS, H5 Automerge.

| | H1 | H2 | H3 | H4 | H5 |
|---|---|---|---|---|---|
| m1 | C (no outside PRs) | F (32 domains; adapters live in their monorepo) | N | F | N |
| m2 | C | L | N | N | N |
| m3 | K (issue: document the contract and its conformance) | N | N | N | N |
| m4 | **K** (session package, backend-neutral tests, a FeltDB backend) | L | L | L | R |
| m5 | **K** (conformance suite for transaction-aware sessions) | K (`_test-utils`) | K (`@workflow/world-testing`) | K (`checkpoint-validation`) | K |
| m6 | K (after the slim package) | L (workflows and memory domains only, composite store) | L (also needs a queue, streams, locks) | R (no semantic edge) | R |
| m7 | N | N | N | N | N |
| m8 | C (Python has no equivalent hook) | N | N | F (no Python binding) | N |

### P5. Framework-neutral idempotency record core

Hosts: H1 Hono, H2 Fastify/Express, H3 NestJS, H4 Python ASGI, H5 Powertools.

| | H1 | H2 | H3 | H4 | H5 |
|---|---|---|---|---|---|
| m1 | X (Hono lists third-party middleware rather than shipping it) | X | R | N | R (Lambda-shaped) |
| m2 | N | N | N | N | R |
| m3 | N | N | N | N | N |
| m4 | L (only if `@idempot/*` and `node-idempotency` cannot be joined) | L | R | R | R |
| m5 | K (IETF-draft vectors, shared with P1) | K | R | K | R |
| m6 | L (FeltDB, SQLite and Redis stores) | L | R | R | R |
| m7 | O (`@idempot/core` already implements the draft) | O | R | R | O |
| m8 | L | L | R | L | O |

### Elimination result

What remains when everything owned, closed, low-reach, ill-fitting or against guidance is removed:

1. **P1·H2·m2/m4 + P1·H1·m3 + P1·H1·m5** form one coherent line:
   - a neutral MCP idempotency extension package;
   - a `_meta` scheme with a spec issue;
   - a conformance scenario.
2. **P3·H1·m1**: FastMCP method-semantics inference, a small native contribution with transitive reach.
3. **P2·H2·m3**: OTel outcome attributes, as a parallel vendor-neutral track that becomes native through the TS SDK's
   built-in OTel emission.
4. **P4·H1·m4/m5**: an OpenAI Agents JS transaction-aware session conformance suite plus the FeltDB backend. This is
   FeltDB's best direct-adoption slot. It requires the slim package first.
5. **P1·H4·m3, P1·H5·m3, P2·H4·m3**: low-cost standards comments that reinforce #1. Do them only after #1 has a
   prototype to point at.

P5 collapses into "join `@idempot/*`, don't fork it". This keeps the fragmented HTTP space from getting another
package.

---

## 7. Ranked distribution-leverage matrix

Weights:

| Code | Dimension | Weight |
|---|---|---|
| Reach | Downstream distribution reach | 20 |
| Found | Foundational position in the dependency graph | 20 |
| Util | Independent utility to the host project | 15 |
| NoInst | Adoption without explicit Boundry installation | 15 |
| Fit | Fit with AppPort or FeltDB's implementation | 10 |
| Accept | Upstream acceptance likelihood | 10 |
| Cost | Implementation and maintenance cost (higher means cheaper) | 5 |
| Def | Long-term strategic defensibility | 5 |

The scores are judgements against the evidence above, not measurements.

| Rank | # | Candidate | Reach | Found | Util | NoInst | Fit | Accept | Cost | Def | **Total** | Class |
|---|---|---|---|---|---|---|---|---|---|---|---|---|
| 1 | 1 | MCP idempotent `tools/call` extension (endpoint) | 20 | 20 | 14 | 15 | 10 | 4 | 2 | 4 | **89** | F |
| 2 | 8 | OTel MCP outcome and idempotency attributes | 18 | 18 | 10 | 15 | 7 | 5 | 3 | 3 | **79** | F |
| 3 | 4 | MCP conformance: lost-response and retry scenarios | 12 | 16 | 13 | 15 | 8 | 8 | 4 | 2 | **78** | F |
| 4 | 6 | Response-level outcome certainty | 16 | 16 | 11 | 15 | 10 | 3 | 3 | 3 | **77** | F |
| 5 | 7 | Recover lost `CreateTaskResult` | 16 | 18 | 11 | 15 | 9 | 2 | 2 | 3 | **76** | F |
| 6 | 2 | Neutral MCP idempotency extension (TS) | 14 | 12 | 13 | 9 | 10 | 8 | 4 | 3 | **73** | I |
| 7 | 5 | IG retry-safety scheme | 12 | 14 | 10 | 15 | 9 | 6 | 4 | 2 | **72** | F |
| 8 | 15 | FastMCP method-semantics inference | 16 | 8 | 14 | 15 | 5 | 7 | 5 | 1 | **71** | Fw |
| 9 | 3 | Neutral MCP idempotency extension (Python) | 14 | 12 | 12 | 9 | 9 | 5 | 3 | 3 | **67** | I |
| 10 | 10 | IETF draft comment | 8 | 14 | 8 | 15 | 9 | 6 | 5 | 2 | **67** | F |
| 11 | 13 | A2A duplicate `messageId` | 8 | 12 | 9 | 15 | 8 | 6 | 5 | 1 | **64** | F |
| 12 | 12 | Arazzo retry clarification | 6 | 12 | 9 | 15 | 8 | 7 | 5 | 1 | **63** | F |
| 13 | 42 | FeltDB outcome table as test vectors | 4 | 12 | 8 | 15 | 10 | 7 | 5 | 2 | **63** | F |
| 14 | 11 | OAI `x-idempotency` registry entry | 6 | 10 | 8 | 15 | 8 | 6 | 4 | 1 | **58** | I |
| 15 | 18 | Neutral HTTP idempotency core | 8 | 10 | 13 | 4 | 9 | 7 | 3 | 3 | **57** | I |
| 16 | 28 | Home Assistant MCP subscriptions | 8 | 6 | 12 | 15 | 6 | 4 | 2 | 2 | **55** | P |
| 17 | 17 | django-mcp-server annotations | 6 | 4 | 12 | 15 | 5 | 6 | 5 | 1 | **54** | Fw |
| 18 | 31 | FeltDB OpenAI Agents JS session (with #32) | 10 | 6 | 12 | 3 | 10 | 6 | 3 | 3 | **53** | P |
| 19 | 33 | FeltDB Mastra workflows and memory | 12 | 7 | 11 | 3 | 9 | 5 | 1 | 3 | **51** | P |
| 20 | 35 | FeltDB LangGraph JS checkpointer | 14 | 7 | 7 | 3 | 6 | 6 | 3 | 1 | **47** | P |
| 21 | 34 | FeltDB Vercel Workflow World | 6 | 8 | 9 | 3 | 7 | 8 | 1 | 2 | **44** | P |
| 22 | 29 | `@appport/mcp` emits standard annotations | 2 | 2 | 10 | 0 | 10 | 10 | 5 | 2 | **41** | Int |
| 23 | 37 | FeltDB Automerge subduction adapter | 2 | 6 | 8 | 3 | 9 | 7 | 4 | 2 | **41** | P |
| — | 21–27, 38–40 | Rejected (§14) | | | | | | | | | <35 | |

Two ways to read the table:

- **Ranks 1, 2, 4 and 5 (#1, #8, #6, #7) are endpoints. Ranks 3, 6 and 8 (#4, #2, #15) are the first moves that
  make those endpoints acceptable.** Rank 1's acceptance score (4) is the bottleneck. It rises only with a working prototype (#2), a conformance
  scenario (#4) and a working-group sponsor.
- **FeltDB's best adapter opportunity scores 53**, well below AppPort's best (89). Its highest score (63, #42)
  comes from giving its semantics away as test vectors, not from the engine. That gap is the honest answer to "can FeltDB
  be foundational?".

---

## 8. Dependency graphs and downstream adoption for the top candidates

### 8.1 MCP idempotency extension (#1, #2, #4)

```
MCP spec extension "idempotent tool calls" (H1)
 ├─ @modelcontextprotocol/sdk v1 / core+server+client v2  (101.7M + 53M/45M/26M per week; 102,018 dependents of v1)
 │    ├─ framework adapters: @modelcontextprotocol/{node,express,hono,fastify} (9.1M/849k/242k/82k)
 │    ├─ mcp-handler (2.03M), @hono/mcp (573k), @rekog/mcp-nest (318k), @nestjs/mcp, @orpc/mcp, nuxt mcp-toolkit
 │    └─ Cloudflare agents (3.55M) → every McpAgent server
 └─ mcp (Python) (105.9M; 28,828 dependents)
      ├─ FastMCP (36.7M) → from_openapi / from_fastapi users
      └─ fastapi-mcp (298k), django-mcp-server (87k)
```

- **How adoption propagates.** The framework adapters say outright that they "intentionally do not add new MCP
  features". So a feature that lands in the SDKs reaches every server built on them, with no adapter changes. The client
  side matters as much: if the SDK client's retry path generates a key and reuses it on retry, every MCP host gets
  safe retries without the model or the application doing anything.
  - This adoption is **native** (in the SDKs) and **standard** (other-language SDKs implement the spec). It is the
  strongest kind available.
- **Before standardization**, the prototype is a direct-adoption package (`npm i <neutral-name>`) built on SDK v2's
  public `ServerExtension` API. That is a small but real step.
- **Boundry installed:** no, at every stage. AppPort's runtime can implement the same `_meta` key as one more
  conforming server.

### 8.2 OTel attributes (#8)

```
semantic-conventions-genai (YAML + Weaver)
 └─ @modelcontextprotocol/sdk emits OTel natively (packages/core-internal/src/shared/openTelemetry.ts)
 └─ mcp (Py) emits natively (src/mcp/server/_otel.py)
 └─ Traceloop opentelemetry-instrumentation-mcp (374k PyPI) and vendors' GenAI dashboards
```

Accepted attributes, such as an outcome-certainty value on a tool-call span and idempotency-key presence and replay,
flow to every observability backend that reads GenAI conventions. **Native and standard** adoption. No Boundry
installed.

### 8.3 FastMCP method inference (#15)

```
FastMCP OpenAPIProvider (from_openapi / from_fastapi)  36.7M PyPI (whole package)
 └─ every generated server gets readOnlyHint / idempotentHint / destructiveHint from GET/HEAD/PUT/DELETE
     └─ every MCP client that gates approval on hints (e.g. app-store submissions that require all three hints)
```

**Native** adoption. Precedent exists: oRPC `registrar.ts:97-102`, trpc-to-mcp, rmcp-openapi #73. No Boundry
installed.

### 8.4 FeltDB in OpenAI Agents JS (#31, #32)

```
@openai/agents-core (2.45M)  → runner requires SessionHistoryTransactionAwareSession to resume a pending transaction
 └─ in-repo: MemorySession only
 └─ third party: StackOne sessions package (no transaction support)
 └─ candidate: neutral conformance suite + a FeltDB-backed session (and, honestly, a node:sqlite one)
```

**Direct** adoption only. Users must install the adapter, so **Boundry (FeltDB) is installed**. It reaches the
ecosystem only through OpenAI's docs or examples listing it, which OpenAI controls.

---

## 9. Specific upstream contributions, top candidates

### 9.1 Neutral MCP idempotency extension: prototype (#2), leading to the specification (#1)

- **Repository and paths:**
  - `modelcontextprotocol/typescript-sdk@09a097de`: `packages/server/src/server/extension.ts`
    (`ctx.use('tools/call', middleware)`, `ctx.capability`); client retry path in `packages/client`.
  - `modelcontextprotocol/modelcontextprotocol@dcf4f11c`: `docs/specification/draft/server/tools.mdx:174`;
    `schema/draft/schema.ts` (~L1927-1990, `ToolAnnotations`); `seps/1686-tasks.md` L851-860;
    `seps/2663-tasks-extension.md` L41.
- **What exists now:** `idempotentHint` (a property claim, read by no SDK). A community Google Doc called "MCP Tool
  Idempotency". Third-party gateways using `_meta.idempotencyKey`; this evidence is secondhand and **Unverified**.
- **What is missing:**
  - a request key and its scope binding (principal or session, tool, canonical arguments);
  - defined responses for replay, in-flight and mismatch, mirroring the IETF draft's 409/422;
  - a capability flag so clients can discover support;
  - a response-level marker separating a settled outcome from an unknown one;
  - recovery for a lost response.
- **Proposed contribution:**
  - An Apache-2.0 or MIT package with a neutral name, no `@appport` scope and no Boundry dependency. It provides:
    - a server extension that dedupes `tools/call` on a namespaced `_meta` key and stores outcomes behind a tiny
      store interface (memory and SQLite in-package; FeltDB is an optional separate store);
    - a client helper that generates one key per logical call and reuses it on retry;
    - a reconciliation read for an unknown outcome.
  - A language-neutral JSON vector corpus. Its seeds are AppPort's `idempotency-binding` and `idempotency-claims` tests
    and FeltDB's `txd1` outcome table (#42).
  - After that, an issue in the spec repository and in `#tasks-events-wg`. The issue cites the spec's own sentence, the
    SEP-1686 reversal and the prototype, and asks **why** client-generated IDs were reversed before proposing
    anything.
- **Why the host benefits:** it closes a gap the specification itself documents (duplicate side effects after lost
  responses), and does it as an opt-in extension that costs servers nothing unless they enable it.
- **How downstream distribution works:** in stages, as in §8.1. Standalone package, then `experimental-ext-*`
  repository (the SEP-2133 path), then Extensions Track SEP, then SDK implementations.
- **Boundry installed:** no.
- **Tests required:**
  - Replay returns the identical result without running the handler again.
  - The same key with different arguments is a conflict.
  - Two concurrent identical requests produce exactly one execution.
  - A crash between the effect and the recorded outcome yields unknown, never a silent re-run.
  - Authorization is re-checked on replay.
  - Clients without the extension are unaffected.
  - A Python port passes the same JSON vectors.
- **Estimated scope:**
  - TS package: about 600 to 900 lines plus tests, 2 to 3 weeks.
  - Vectors: 1 week.
  - Python port: 2 weeks.
  - Specification process: months; realistically the 2027-09 release cycle, since the 2027-03-30 release has a soft
    freeze around mid-January 2027.
- **Upstream process:**
  - SDK: an issue before any feature PR, or the PR is closed.
  - Specification: a SEP needs a working-group sponsor and a prototype, and conformance tests are required for Final
    (SEP-2484).
  - "Low-effort or obviously AI-generated issues will be closed" (`typescript-sdk/CONTRIBUTING.md`). Issues must be
    written and owned by a person.
- **Evidence and confidence:**
  - Gap: **High**, from the specification text and schema.
  - Demand: **Medium** (community doc, gateway reports, OpenAI forum thread; secondary).
  - Acceptance: **Low to medium**. Maintainers rejected client IDs once for reasons we have not verified. Their own
    guidance favours this shape: prototype in `_meta`, and if a behaviour "is asking for a contract", put it in the
    runtime or transport rather than in `ToolAnnotations` (blog `2026-03-16-tool-annotations.md`).

### 9.2 MCP conformance scenario (#4)

- **Repository:** `modelcontextprotocol/conformance@540e9bdc`: `src/seps/sep-2663.yaml`, `src/scenarios/{client,server}`,
  `AGENTS.md`, `CONTRIBUTING.md`.
- **What exists now:** about 20 checks for SEP-2663 (capability negotiation, polymorphic results, durable create,
  per-status `tasks/get`). There is no lost-response, retry, idempotency or annotation scenario.
- **What is missing:** checks that a server's existing MUSTs hold under a simulated lost response and a retried
  request. Coverage must be diffed against `sep-2663.yaml` first.
- **Proposed contribution:** one scenario with several checks ("fewer scenarios, more checks"). It must pass against
  the bundled everything-server and show a failing case.
- **Why the host benefits:** it tests under-covered MUSTs in every SDK's CI.
- **How downstream distribution works:** the scenario runs against every SDK.
- **Boundry installed:** no.
- **Tests required:** the scenario itself, plus a failing fixture.
- **Estimated scope:** 1 to 2 weeks.
- **Upstream process:** an issue first; discuss in `#conformance-testing-wg`; agents must be pointed at a specific
  MUST, not at the repository.
- **Confidence:**
  - Acceptance: **medium to high**, because CONTRIBUTING names new scenarios as "the most valuable contributions".
  - Strategic yield: **indirect**. It builds standing with the working group that would sponsor #1.

### 9.3 FastMCP method-semantics inference (#15)

- **Repository:** `PrefectHQ/fastmcp@19e012a3`: `fastmcp_slim/fastmcp/server/providers/openapi/routing.py:81`
  (`DEFAULT_ROUTE_MAPPINGS = [RouteMap(mcp_type=MCPType.TOOL)]`); `components.py:261` already accepts `annotations`;
  `provider.py:89,354` (`mcp_component_fn`).
- **What exists now:** every route becomes a tool with no hints, unless the user writes a callback.
- **What is missing:** a default derivation:
  - `GET`, `HEAD`, `OPTIONS` and `QUERY` give `readOnlyHint=true`;
  - `PUT` and `DELETE` give `idempotentHint=true`;
  - `DELETE` gives `destructiveHint=true`;
  - `POST` leaves hints unset (the specification's defaults stand);
  - an explicit OpenAPI extension or callback overrides all of these.
- **Why the host benefits:** generated servers become usable by clients that gate on hints, with no user code.
- **How downstream distribution works:** natively, to every `from_openapi` and `from_fastapi` user.
- **Boundry installed:** no.
- **Tests required:** a mapping test for each method; override precedence; no change when hints are explicit.
- **Estimated scope:** under 150 lines plus tests.
- **Upstream process:** an enhancement issue in the form's format (`### Library: Python`, `### Enhancement`). It needs
  a maintainer-approved design and assignment before a PR, and the PR must say `Fixes #N`.
- **Confidence:** gap **high**; acceptance **medium**.
  - **Risk:** the maintainers may judge that RFC 9110 semantics are not trustworthy for arbitrary APIs; MCP's hint
    defaults are deliberately pessimistic. An opt-in flag is the fallback design.
  - **Strategic yield:** credibility and reach, not AppPort semantics.

### 9.4 OTel GenAI attributes (#8, #9)

- **Repository:** `open-telemetry/semantic-conventions-genai@56cac97c`. The core repository marks GenAI as moved.
- **What exists now:** `mcp.method.name`, `mcp.session.id`, `mcp.resource.uri`, `mcp.protocol.version`. A timeout
  shows up as `error.type` set to an exception name. A2A already has `a2a.task.id` and `a2a.task.state`.
- **What is missing:**
  - MCP task attributes;
  - an outcome-certainty attribute (for example settled or unknown) on tool-call spans;
  - idempotency-key presence and whether a response was a replay. The key itself must not be recorded.
- **Proposed contribution:** a YAML change regenerated with Weaver, plus a short rationale citing `tools.mdx:174`.
  - **Do not** propose an attribute for a concept MCP has not adopted. Start with task attributes and outcome
    certainty, which can be observed today (a timed-out `tools/call` is factually indeterminate).
- **Why the host benefits:** MCP observability gets parity with A2A, and dashboards can tell "failed" apart from "we
  don't know".
- **How downstream distribution works:** natively through the SDKs' built-in OTel emission.
- **Boundry installed:** no.
- **Tests required:** Weaver policy checks; one SDK emission test, as a follow-up in the SDK.
- **Estimated scope:** 1 to 2 weeks, plus review cycles.
- **Upstream process:** CLA, an issue, then a PR in the GenAI SIG.
- **Confidence:** gap **high**; acceptance **medium**. The SIG is active and favours observable facts over proposed
  concepts.

### 9.5 FeltDB: transaction-aware session conformance and backend (#31, #32)

- **Repository:** `openai/openai-agents-js@149ddfeb`:
  - `packages/agents-core/src/memory/session.ts:152-170` holds the contract text: *"Implementations must persist the
    operation identifier and history change atomically. Repeating an operation identifier with the same transaction
    must succeed without applying the transaction again. Reusing an operation identifier with a different
    transaction, or attempting to replace a suffix that does not match, must fail without changing history."*
  - `memorySession.ts:115` is the only implementation.
  - `runner/sessionPersistence.ts:3369-3372` is where the runner calls it.
- **What is missing:** any durable implementation, and any conformance suite that a durable implementation could
  claim.
- **Proposed contribution:**
  - **(a)** A backend-neutral, published conformance suite for this contract. This is an independent package; our
    PRs to OpenAI are impossible (**"We do not accept pull requests from non-collaborators"**, `CONTRIBUTING.md`).
  - **(b)** Two reference sessions passing that suite: `node:sqlite` and FeltDB.
  - **(c)** One evidence-backed issue that reports the missing durable reference and offers the suite.
  - Offering the SQLite implementation is deliberate. The suite has value without FeltDB; FeltDB has to win on its
    merits: browser and IndexedDB support across tabs, and verified-duplicate replay.
- **Why the host benefits:** users get a durable backend that is proven against the exact atomicity and idempotency
  contract the runner relies on.
- **How downstream distribution works:** direct installation, plus a docs listing if OpenAI chooses to add one.
- **Boundry installed:** **yes**, for the FeltDB backend. It is not needed for the suite or the SQLite session.
- **Prerequisites in FeltDB:**
  - a slim storage-only package, with no Studio, React or Rust sources;
  - support for Node 22.23+, matching OpenAI's minimum;
  - one id rule across the collection and transaction APIs;
  - deterministic structural comparison of items for the same-transaction check.
- **Tests required:**
  - the suite's contract tests: same id and same transaction is a no-op; same id with a different transaction fails;
    a suffix mismatch fails; nothing is half-applied;
  - crash between record and history;
  - concurrent writers;
  - resume after process restart.
- **Estimated scope:** slim package, 2 to 4 weeks in FeltDB; suite plus two sessions, 2 weeks.
- **Confidence:** gap **high**. Downstream reach for FeltDB: **low to medium**. The audience is real (2.45M a week),
  but adoption is opt-in and uncurated.

---

## 10. Evidence of maintainer interest and acceptance likelihood

| Target | Evidence of interest | Evidence of risk | Likelihood |
|---|---|---|---|
| MCP idempotency (#1) | The specification names the problem (`tools.mdx:174`). SEP-1686 designed for it (L851-860). The maintainers' annotations blog: prototype in `_meta`; contracts belong outside `ToolAnnotations`. Community doc; forum thread "Making MCP write tools safe against duplicate calls" | Client IDs were reversed in 2025-11-25, reason **Unverified**. Small team. Release timing | Low to medium; rises with a prototype and a sponsor |
| MCP conformance (#4) | CONTRIBUTING: new scenarios are "the most valuable contributions"; per-SEP YAML exists | Overlap with existing `sep-2663.yaml` checks | Medium to high |
| Tool Annotations IG (#5, #6) | `schemes/index.md`: "the place to try a new definition-level annotation"; `docs/open-questions.md:73` lists hint coexistence as open | Effect classes already owned (action-metadata `outcome`, WebMCP `effectHint`, `undo-cost.v1`) | Medium, for schemes not covered |
| OTel GenAI (#8) | MCP conventions exist but are thin; A2A precedent | SIG bandwidth; preference for implemented concepts | Medium |
| FastMCP (#15) | Annotations are already plumbed (`components.py:261`); oRPC, tRPC and rmcp precedent; reported app-store hint requirements | Design-approval gate; pessimistic hint defaults are intentional | Medium |
| OpenAI Agents (#31, #32) | The contract is written; the runner depends on it | No outside PRs; uncurated ecosystem | Issue: medium. Listing: unknown |
| IETF draft (#10) | Rev 09 active, nearing WG Last Call | Late in the process; scope creep is unwelcome | Low to medium, as a comment |

No maintainer has been contacted. "Interest" above means written, public, in-repository statements; it is not an
endorsement of our proposal.

---

## 11. AppPort and FeltDB opportunity separation

| | AppPort | FeltDB |
|---|---|---|
| What is distributable | Semantics: idempotency binding, unknown outcomes, reconciliation, method-to-effect derivation | An embedded engine whose payload-bound transaction identity is genuinely tested on every runtime |
| Highest realistic layer | **Standard** (MCP extension, OTel attributes), reached through the SDKs | **Platform/Infrastructure adapter**: an optional backend in agent and workflow persistence slots |
| Adoption mode | Standard, then native, then transitive | Direct, with possible docs listing |
| Boundry installed by beneficiaries | No | Yes (the adapter and the slim FeltDB package) |
| Prerequisites | Make the spec repository public; fix the `invocation` schema drift; extract language-neutral vectors; a runnable conformance kit; emit standard MCP annotations in `@appport/mcp` | Slim package; Node 22 support; one id rule; Rust plain writes synced by default; TTL on every runtime; Python binding (later) |
| What links them | FeltDB's outcome table contributes test vectors (#42); FeltDB can be one store for the neutral idempotency package | — |
| What must not link them | No upstream package may depend on `@appport/*` or `@feltdb/*`. The neutral package's FeltDB store is a separate, optional package | — |

---

## 12. Recommended first contribution

**Build the neutral MCP idempotent-tool-call extension as a standalone, MCP-native package with a language-neutral
vector corpus. Then open one human-authored issue in the MCP specification repository that cites the specification's
own lost-response sentence, the SEP-1686 reversal and the working prototype, and asks why client-generated
identifiers were withdrawn.**

Why this one, over the lower-risk options:

- It is the **only unowned gap at the foundational layer that AppPort has already implemented and tested**.
  `idempotency-binding.test.ts`, `idempotency-claims.test.ts`, `outcome-classification.test.ts` and
  `reconciliation.ts` exist today.
- It is the **only candidate whose endpoint reaches roughly 200M weekly SDK installs with no Boundry install**.
- Maintainer guidance says to prototype in `_meta` first. The prototype is therefore not optional work before
  contributing; it *is* the accepted contribution path.
- It needs **no permission to start**. Package, vectors and tests are our own work. The single outward action, the
  issue, is the one step that needs owner authorization.
- FastMCP (#15) and the conformance scenario (#4) are cheaper, but neither carries AppPort's distinctive semantics.
  They are the right second and third moves, run in parallel to build standing.

**Definition of done for the first contribution:**

1. The package passes its own tests in two languages against the same JSON vectors.
2. It runs unmodified on stock `@modelcontextprotocol/sdk` v2 servers and clients.
3. Clients without the extension are unaffected.
4. An AppPort server and a plain MCP server both pass the vectors.
5. The issue is drafted for owner review.

---

## 13. 90-day upstream contribution sequence

Every item marked **[auth]** is an outward action that needs owner authorization at the time it is taken.

| Weeks | AppPort track | FeltDB track | Exit evidence |
|---|---|---|---|
| 1–2 | Prerequisites: fix the `invocation` schema drift; extract idempotency and outcome vectors from existing tests into `conformance/`; decide whether to make the spec repository public (owner decision) | Slim storage-only package design; unify the id rule; Node 22 CI job | Vectors run against the AppPort reference and a stdlib Python server |
| 2–4 | Build the neutral TS extension package (server extension, client retry helper, reconciliation read) on SDK v2 | Slim package implemented; size budget under 500 kB; no peer dependencies | The package passes the vectors on stock SDK v2 |
| 3–4 | **[auth]** FastMCP enhancement issue (#15) with the design; **[auth]** conformance issue (#4) after diffing `sep-2663.yaml` | Backend-neutral transaction-aware-session conformance suite (#32) | Issues filed by a person; linked designs |
| 5–6 | Python port of the extension package; same vectors | `node:sqlite` and FeltDB sessions pass the suite | Two languages and two backends, one corpus |
| 6–7 | **[auth]** MCP spec issue and `#tasks-events-wg` post citing `tools.mdx:174`, SEP-1686/2663 and the prototype; ask about the reversal first | **[auth]** OpenAI Agents JS issue offering the suite | Maintainer response recorded (any outcome) |
| 7–9 | FastMCP PR if assigned; conformance scenario PR if the issue is accepted | Publish the session packages; crash, restart and concurrency tests | PR CI green upstream |
| 8–10 | **[auth]** OTel GenAI issue and PR: MCP task attributes plus outcome certainty | Mastra workflows and memory adapter spike against `_test-utils` (decide go or no-go) | Weaver checks pass |
| 10–13 | If the working group shows interest: draft an `experimental-ext-*` README and SEP skeleton with a sponsor; **[auth]** IG scheme for retry safety (#5). If rebuffed: record the reasons, keep the package as direct adoption, and stop | Decide on the Python binding only if the LangGraph or Mastra signal justifies it | A written go/no-go with evidence |

**Stop rules:**

- If the MCP maintainers say the reversal was deliberate and they will not revisit it, stop specification work. The
  package continues only if it shows independent pull: dependents or issues from strangers.
- If FeltDB's slim package cannot get under the size budget without forking the engine, stop the FeltDB adapter track.

---

## 14. Risks and rejected opportunities

### Risks

1. **Acceptance risk on the endpoint.** The MCP maintainers reversed client-generated IDs once. If the reason was
   security or authorization binding, our proposal must answer it directly. AppPort already binds keys to the
   principal and re-checks authorization on replay; that is the argument to bring.
2. **No external evidence of demand for AppPort itself.** The benchmark is unresolved, nothing has been submitted
   upstream, and there are no dependents. The strategy deliberately does not depend on AppPort adoption.
3. **Private specification repository.** An unpublished specification cannot be cited upstream. The vectors and the
   package must stand alone, or the repository must be made public.
4. **FeltDB credibility gaps.** Power loss is unproven on hardware. Rust plain writes are not synced by default. The
   WASM build is stateless. The package is heavy. Any upstream maintainer will find these within an hour.
5. **AI-generated contribution policies.** The TS SDK closes "obviously AI-generated issues". Python discourages
   agent-written PRs. FastMCP runs agent triage. Every issue must be written, owned and followed through by a person.
6. **Duplication risk.** `@idempot/*` and `node-idempotency` already exist in HTTP. We join them; we do not fork them.
7. **Evidence limits.** GitHub issue and PR listings could not be read, so some "no existing issue" claims rest on
   in-repository files and search. Re-check with `gh` or a browser before filing.

### Rejected opportunities

| Rejected | Why (evidence) |
|---|---|
| AppPort as a competing standalone protocol (#21) | MCP has more than 200M weekly SDK installs; AppPort has no outside users. Competing would be "replacing mature infrastructure" with no compelling reason |
| Build-time capability manifest or `/.well-known` capability file (#22) | SEP-2127 Server Cards deliberately exclude tools ("primitive exclusion as a safety property"); `/.well-known/ai-catalog.json`, A2A `agent-card.json` and RFC 9727 `api-catalog` already own discovery |
| Another framework-to-MCP adapter (#23) | `mcp-handler`, `@hono/mcp`, `@nestjs/mcp`, `@rekog/mcp-nest`, `@orpc/mcp`, nuxt `mcp-toolkit`, FastMCP, fastapi-mcp and Cloudflare `agents` cover every major framework |
| Runtime-core contribution to Node, Deno or Bun (#24) | No hook and no proposal found; their permission models sandbox processes, not operations |
| CloudEvents outcome extension, WIT effect annotations, Agent Skills fields (#25–#27) | Wrong layer, or no attribute mechanism |
| New core `ToolAnnotations` booleans | Contradicts maintainer guidance (hint vs contract) |
| Richer effect classes | Owned: action-metadata `outcome`, WebMCP `effectHint`, SEP-1984, `undo-cost.v1` |
| A "Standard Capability" TypeScript interface | Standard Schema worked because validator libraries implemented it at launch; this would have no implementers |
| FeltDB unstorage or keyv driver (#39) | Last-write-wins APIs hide every FeltDB differentiator; keyv's reach is transitive cache use |
| FeltDB ORM drivers (#40) | Prisma `SqlDriverAdapter` and Kysely `Driver` execute SQL strings for fixed dialects |
| FeltDB RxDB storage (#38) | Needs a Mango query engine and a checkpointed change stream; the ecosystem's production storages are paid |
| FeltDB LangGraph Python, OpenAI Agents Python | No Python binding; no transactional hook in OpenAI's Python sessions |
| FeltDB inside PGlite, Electric, Cloudflare Agents or durable-execution engines | Postgres-bound or hardwired storage; FeltDB would compete, not plug in |
| First-party Hono or Fastify idempotency middleware | The frameworks defer to third-party listings |
| Superficial MCP integrations | Generic MCP already solves the transport; the Cua work shows the vendor `_meta` keys are lost on stock clients |

---

## 15. Final strategic decision

1. **What is the highest distribution layer AppPort can realistically occupy?**
   The **standard** layer, as the source of an MCP extension for idempotent, outcome-truthful tool calls and of
   matching OTel attributes. It reaches the SDKs natively. The AppPort protocol and runtime themselves stay at the
   product layer.

2. **What is the highest distribution layer FeltDB can realistically occupy?**
   **Infrastructure/Platform adapter**: an optional, well-tested backend in agent and workflow persistence slots whose
   contracts demand atomic idempotent writes. It is not foundational. Its semantics (the payload-bound transaction
   outcome table) can inform a standard as test vectors without creating any dependency.

3. **Which foundational projects offer the greatest leverage?**
   The MCP specification with its TS and Python SDKs (about 100M a week each), then OpenTelemetry GenAI semantic
   conventions (emitted natively by both MCP SDKs). The MCP conformance suite is the cheapest way to build standing
   with them.

4. **What could become a transitive dependency rather than an optional integration?**
   The idempotency behaviour, **as SDK code**, if the extension is standardized. Before that, nothing we own is
   realistically transitive. `@appport/protocol` is dependency-free but has no users and no reason for others to
   depend on it.

5. **Where should we contribute to an existing project instead of creating our own?**
   - MCP specification and conformance (idempotency, lost-response scenarios);
   - FastMCP (method-semantics inference);
   - OTel GenAI (outcome and task attributes);
   - the IETF draft and Arazzo (comments on retry and indeterminate outcomes);
   - `@idempot/*` (join it; do not fork the HTTP idempotency space).

6. **Where should we create a small independent package that others can adopt?**
   - The MCP idempotency extension prototype (TS, then Python), with a neutral name and no Boundry dependency.
   - The backend-neutral conformance suite for OpenAI Agents transaction-aware sessions.
   - A slim FeltDB storage package that the FeltDB session adapter depends on.

7. **Is there an existing standard we should extend rather than compete with?**
   Yes: MCP. Also the IETF Idempotency-Key draft (whose 409/422 semantics the MCP extension should mirror) and OTel
   semantic conventions. We should not compete with MCP, A2A, OpenAPI or Server Cards.

8. **What is the single best first contribution?**
   The neutral MCP idempotent-tool-call extension package plus the language-neutral vectors. Then one person-authored
   MCP issue, which needs authorization.

9. **What is the path from that contribution to broader ecosystem adoption?**
   - a package on stock SDK v2, with vectors and a Python port;
   - an MCP issue and a working-group discussion;
   - a conformance scenario;
   - an `experimental-ext-*` repository with a sponsor;
   - an Extensions Track SEP;
   - implementations in both official SDKs, including automatic key reuse in the client retry path;
   - every MCP framework adapter and server inherits it;
   - OTel attributes make replays and unknown outcomes visible in every backend.

10. **What should we explicitly avoid?**
    - Another MCP adapter, discovery file or manifest format.
    - A competing protocol.
    - `@appport/*` or `@feltdb/*` dependencies in anything we propose upstream.
    - Vendor `_meta` keys that only our runtime understands.
    - FeltDB adapters for last-write-wins or SQL-dialect interfaces.
    - Treating our forks' unsubmitted PRs as adoption.
    - AI-authored issues or PRs filed without a person owning them.
    - Claiming FeltDB power-loss durability.

### Final test

*If a developer builds with Node, Next.js, Vite, Rust, Python or another mainstream ecosystem, can they benefit from
AppPort or FeltDB without adopting FeltKit, AppBoundry or the rest of Boundry?*

- **Today: no**, not in any way we can measure.
- **After this plan, for AppPort's semantics: yes**, if the extension is standardized. Any MCP server or client on the
  official SDKs, in Node, Next.js via `mcp-handler`, Python via FastMCP and so on, would get safe retries and truthful
  outcomes without knowing Boundry exists. Before standardization, the benefit is one small neutral package away.
- **For FeltDB: yes, but only by choosing it**, as an optional backend once a slim package exists. That is
  ordinary direct adoption, and FeltDB should be measured that way rather than as foundational infrastructure.

The real distribution opportunity is AppPort's semantics, given away through MCP. FeltDB's opportunity is to be the
best-proven implementation of those same semantics for state.
