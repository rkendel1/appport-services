# Kestra contribution roadmap

Status: **research only, 2026-12-29.** No Kestra source was modified. No issue, comment, PR or maintainer contact was made. Supersedes the first-pass report written into a local Kestra clone (`docs/architecture/EXTERNAL_EXECUTION_RELIABILITY_OPPORTUNITIES.md`, not pushed), which this revalidation corrects in three places (§3).

**Evidence labels:**

| Label | Meaning |
|---|---|
| **[SRC]** | verified in source at the commit below, with a path and line |
| **[TEST-SRC]** | the behaviour is asserted by an existing Kestra test (read, not run) |
| **[ISSUE]** | reported in an issue or PR, as seen through GitHub's search API on 2026-12-28/29 |
| **[DISC]** | found by a parallel discovery pass with path and line, **not re-read by me** |
| **[INF]** | inferred from architecture |
| **[PROP]** | proposed design |
| **[UNVERIFIED]** | not established |

**Nothing has been reproduced at runtime.** Kestra was not built (Java 25 and Gradle were not set up), so no claim here is "verified by running".

---

## 1. Executive recommendation

**The best next contribution is to make the Webhook trigger and `subflow()` honour a FAILED execution-create outcome.**

- **What happens today.** When the executor fails to create an execution, it reports `FAILED` [SRC]. The webhook path discards that outcome and answers the caller with a success response for an execution that does not exist [SRC]. `subflow()` also discards it, then polls until its full timeout and reports a timeout instead of the real cause [SRC].
- **What the fix is.** Kestra's API path already maps `FAILED` to an error [SRC], and the fix follows that same pattern: two call sites plus one small helper.
- **Status.** It is a correctness defect with no open issue and no test asserting the current behaviour.

**It belongs to a theme** that Kestra's own issues keep circling: *the boundary does not tell the caller what actually happened.* Two more contributions follow from it:

- **504 responses carry the execution id.** A blocking action that times out returns a generic 504 while the action keeps running. #23902's own motivation is exactly that a client "cannot know if the execution started".
- **The MCP tool timeout tells the truth.** A flow still running after 5 minutes is reported to an agent as "Failed to execute flow", with no execution id.

**The larger items wait for Kestra's own process:**

- **Idempotency (#23902)** and **resume by business key (#23887)** are both marked "not ready for contributions".
- **Conditional KV writes (#23946)** should wait until the maintainers' in-flight rework of the KV write path (PR #23238) lands.

---

## 2. Inspected versions

| Repository | Commit |
|---|---|
| kestra-io/kestra | `develop` at **`ff12b65`** (2026-12-28, "fix(core): keep the working directory out of file input errors"), version `2.2.0-SNAPSHOT`. Re-cloned fresh on 2026-12-29: unchanged. |
| rkendel1/appport | `b4f2e4a` |
| rkendel1/appport-services | `8d988c7` |
| rkendel1/agent-search | `4778b7f` (AppPort Search; inspected, see the Agent Skills report) |
| `@feltdb/core` | 0.29.0 (npm tarball, including its Rust workspace source) |

---

## 3. Revalidating the three prior opportunities

| | A. MCP execution outcomes | B. Execution idempotency (#23902) | C. Conditional KV writes (#23946) |
|---|---|---|---|
| **Behaviour in source** | `McpToolService.runFlowForMcpTask` (`webserver/src/main/java/io/kestra/mcp/McpToolService.java:292`) waits with `.timeout(mcpConfig.toolExecutionTimeout())` (`:319`; default `PT5M`, `McpConfig.java:12`). Any error, the timeout included, becomes `FLOW_ERROR_CALL_TOOL_RESULT`: `isError: true`, "Failed to execute flow" (`:77-80`, `:243`). No execution id is returned on success or on error (`:233-236`). [SRC] | No key anywhere. `ExecutionController.doCreateExecution` (`:1091`) mints the id, reads inputs, then emits `Create` (around `:1123`). The executor creates it asynchronously (`ExecutionCommandMessageHandler.handleCreate`, `executor/.../handler/ExecutionCommandMessageHandler.java:223`). [SRC] | `StorageKVBackend.put` (`core/.../storages/kv/StorageKVBackend.java:39-41`) does `if (!overwrite && get(...).isPresent())` and then writes: check-then-act. Revisions exist (`KVEntry.revision`, `KVEntry.java:15`). [SRC] |
| **Does the problem still exist?** | **Yes, but it is partly intended.** `McpToolControllerRunnerTest.shouldReturnTimeoutErrorViaSseWhenToolCallExecutionTimesOut` (`webserver/src/test/.../McpToolControllerRunnerTest.java:180-204`) **asserts** `isError: true` and "Failed to execute flow" [TEST-SRC]. Reporting a timeout as an error is a tested contract. What is not covered: whether the execution keeps running (nothing kills it), and that the caller gets no id. **Correction to the first report:** this is not an accidental bug. | **Yes.** | **Yes today, but changing.** Open PR **#23238** (maxwo; it has a kestra-ee counterpart, kestra-ee#13771) rewrites the write path: value file first, metadata after, revisions *inserted not upserted*, a conflict means retry [ISSUE]. Backports #23287 and #24102 are open; reads-through-metadata #24137–#24139 were merged 2026-12-23 [ISSUE]. **Correction:** the race I described is being fixed by maintainers. A precondition belongs *on top of* #23238. |
| **Implementation boundary** | `webserver` MCP only. The executor is unaffected. | `webserver` (API), `core` `WebhookService` / `Webhook`, `jdbc*` (new table and migrations), `PurgeExecutions` | `core` KV, `jdbc*` metadata, `worker` (`GrpcKVBackend`), `webserver` `KVController`, `ui` |
| **Existing abstractions to reuse** | The platform MCP execution tools (#22412 "execution recovery tools for the platform MCP server", merged) can look an id up. Whether MCP's Tasks extension (`io.modelcontextprotocol/tasks`) is supported by the pinned MCP Java SDK 2.2.0 (`platform/build.gradle:190-193`) is **[UNVERIFIED]**: Maven Central rate-limited this session; no `taskSupport` symbol appears anywhere in Kestra [SRC]. | `LockRepositoryInterface.create` as atomic insert-or-ignore (`jdbc/.../AbstractJdbcLockRepository.java:38-60`: `onDuplicateKeyIgnore` on Postgres and MySQL, a caught violation on H2); the migration runner; cleaners; `PurgeExecutions` | After #23238: insert-a-revision-or-conflict. Revision-conditional writes then reduce to "insert N+1 only if the highest is N". |
| **Fixed, intended, commercial or out of scope?** | The timeout-as-error is intended and tested. The untrue "failed" text and missing id are not asserted anywhere. | Open, "not ready for contributions", authored by marco-comi (`kind/customer-request`), 0 comments [ISSUE]. Elasticsearch, listed in its acceptance criteria, is not in the OSS repository (no ES repository module) [SRC], so that part is Enterprise. Earlier #7416 was closed "completed" on 2025-02-16 with one unread comment, yet nothing was implemented [ISSUE]. | Being reworked by maintainers. #21432 (concurrent `kv.Set` primary-key violation on H2) was closed as completed [ISSUE]. |
| **Smallest useful contribution** [PROP] | Keep `isError: true` (no protocol change). Make the text true ("the flow is still running"), and add `structuredContent { executionId, state }` on timeout, failure and success. This changes the asserted text of the test at `:203`, so **ask first**. | A comment on #23902 offering the plan (§6.4). Nothing more until it is ready. | After #23238 merges: `If-Match: <revision>` on `KVController` plus the UI editor, which fixes #23946, then a precondition in `KVStore.put`. |
| **Regression test** | `McpToolControllerRunnerTest` style (`@KestraTest(startRunner = true)`, `kestra.mcp.tool-execution-timeout = PT5S`): a blocking flow. Assert the result carries the execution id and a "running" state, and that the execution still exists and is not killed afterwards. **The test fails today** on the missing id. | A repository test: two threads `reserve` the same key, exactly one creates. A controller test: a replay returns `Idempotency-Replayed: true` and stores no files. | Concurrent, not sequential: N writers with `ifRevision = n`; exactly one succeeds and N−1 conflict; no orphan files. Plus #23946's UI-edit race as an integration test. |

**Payload fingerprinting (B), as a question for the maintainers, not a requirement.** #23902 says that on a replay "its inputs are ignored". The alternative is to store a digest of the request and refuse a different request under the same key (422 or 409). That prevents a client bug from silently replaying the first payment for a second amount. Ask whether they want strict binding, a warning, or the issue's behaviour.

---

## 4. Candidate opportunities (25)

**Shared pattern.** Every execution action goes through `AsyncOperationWaiter.submit()` (`core/.../services/AsyncOperationWaiter.java:47-59`), which emits a command and waits for an `AsyncOperationProcessedEvent` with outcome `RUNNING`, `SUCCEEDED` or `FAILED`. `FAILED` counts as terminal (`AsyncOperationProcessedEvent.java:32-39`, `isTerminal() = RUNNING != this`) [SRC]. Callers interpret that outcome inconsistently. Most new candidates are instances of this.

| # | Opportunity | Where | Evidence | Issue / signal |
|---|---|---|---|---|
| K1 | **Webhook and `subflow()` ignore a FAILED Create outcome** | `core/.../plugin/core/trigger/Webhook.java:316-317` (`startExecution(execution).flatMap(__ -> …)` discards the event); `core/.../services/ExecutionService.java:1737-1748` (`emitCreateAndAwait` calls `.block(...)` and drops the result) | [SRC]. `handleCreate` emits `FAILED` on any exception (`ExecutionCommandMessageHandler.java:247-257`). The API maps `FAILED` to 409 (`ExecutionController.java` `awaitBlockingAction`, around `:3511`). No test covers the webhook case [SRC]. | none found |
| K2 | **A 504 on blocking actions drops the execution and operation ids while the action continues** | `ExecutionController.awaitBlockingAction` (`:3483`; `TimeoutException` → `GATEWAY_TIMEOUT` "Operation timed out waiting for state transition") | [SRC]; the command was already emitted and is not withdrawn (`AsyncOperationWaiter.java:51-58`) | #23902's motivation names "a 504" [ISSUE] |
| K3 | **The MCP tool timeout says "failed" for a running flow, and returns no id** | §3 A | [SRC], [TEST-SRC] | related: #23937 (approval, not ready) |
| K4 | Execution idempotency key | §3 B | [SRC] | #23902 not ready |
| K5 | Webhook errors give an empty 500 even when an execution exists or may exist | `Webhook.java:342-350` (`onErrorResume` returns `HttpResponse.of(INTERNAL_SERVER_ERROR)`) | [SRC]; synchronous evaluate failure path `ExecutionController.java:912-922` emits a FAILED `Create`, then returns a bare 500 [SRC] | none found |
| K6 | Some commands never emit a processed event, so the caller always gets a 504 (kill with an IGNORE kill switch; lock on a missing execution) | `ExecutionKilledExecutionMessageHandler:76-78`; `AbstractJdbcExecutionRepository:551-553` | [SRC] for the kill path (IGNORE returns before any processed event); [DISC] for the lock path | none found |
| K7 | Local storage overwrites are not atomic | `storage-local/.../LocalStorage.java:249-267` (writes the final path with `FileOutputStream`); the same class already uses `Files.move(..., ATOMIC_MOVE)` at `:332` | [SRC] | none found; OSS default storage |
| K8 | The processed event is emitted before the executor's transaction commits | `ExecutionCommandMessageHandler:115-177` emits in a `finally` inside the lock function; `AbstractJdbcExecutionRepository.lock:534-570` updates after it returns | [DISC]; the after-commit step pattern exists (`ExecutorCore:334-336`) | PR #17998 fixed a similar follow race (closed) |
| K9 | `wait=true` has no bounded, truthful answer for paused or long executions | `Webhook.java:327-331` (no timeout); API `ExecutionController:1167` (`.timeout(Duration.ofHours(1))`, between items) | [SRC] for both waits; [DISC] that `TimeoutException` is unmapped; the AI `ExecuteFlowTool` already returns `terminated: false` (`:95-96`) | none found |
| K10 | Worker job resubmission has no upper bound | `DefaultServiceLivenessCoordinator.resubmitWorkerTask:499-545`; `WorkerJobReconciler:103-147` | [DISC] | adjacent: #16198, #2230 |
| K11 | Resume a paused execution by business key | `core/.../executor/command/Resume.java:30`; `ExecutionService.resume:1446`; `/resume/by-query` (`ExecutionController:2241`) | [SRC] | #23887 not ready |
| K12 | Revision-conditional KV writes | §3 C | [SRC] | #23946, #21077; PR #23238 in flight |
| K13 | Queue poison messages: crash loop or silent loss | `queue/.../AbstractSubscriber.java:82-108`, `:257-270` | [DISC] | many point fixes (#18355, #18369, #18421, #17328, #17629, #15720, #15145; #16198 open); #22129 and RFC #22702 closed `not_planned` [ISSUE] |
| K14 | Every executor failure becomes 409; a vanished execution becomes 404 | `awaitBlockingAction` around `:3511`; `KestraProblemMappings:129` | [SRC] for the 409 mapping | none found |
| K15 | The CREATE `CrudEvent` fires at different moments on different paths | `WebhookService.java:263` (before confirmation), `ExecutionService.java:1743`, `McpToolService.java:306`; API after confirmation (`ExecutionController:1127`) | [SRC] for the webhook and service sites | none found |
| K16 | Kill reports success when the stop signal to workers failed | `ExecutionKilledExecutionMessageHandler:105-117` (a `QueueException` from `killQueue.emit` is only logged) | [SRC] | adjacent: #13426 (closed), #21754 (not ready) |
| K17 | Retry jitter, and `Retry-After` | `models/tasks/retrys/*`, HttpClient | [SRC] | #22422, #21642 |
| K18 | `PurgeExecutions` purges any state when `states` is unset | `core/.../plugin/core/execution/PurgeExecutions.java:81-85` | [SRC]. **Documented** ("If not set, executions for any states will be purged"), so this is a design change. | none found |
| K19 | Purge removes execution rows before child data and files | `ExecutionService.purge:1199-1223` | [DISC] | #23929 (not ready): support, don't duplicate |
| K20 | Lost subflow or Loop end event on a hard executor crash | `ExecutorCore:352-395` | [DISC] | #23742 (open, team) |
| K21 | Duplicate task-run detection | `worker-controller` `WorkerJobRunningStateStore` | [SRC] | #23912 not ready (team) |
| K22 | `LockService` has no fencing or expiry | `core/.../lock/LockService.java` (implNote around `:22-26`; `unlock` not atomic) | [DISC] | none found |
| K23 | Restart with `revision` returns the old execution | `ExecutionController:1447-1450`; parameter deprecated for removal in 2.2 (`:1434`) | [DISC] | — |
| K24 | Broadcast queue cleaner deletes after 1 h whether or not consumed | `JdbcQueueCleaner` | [DISC] | #15352 (reports accumulation) |
| K25 | AIAgent tool-call observability | `kestra-io/plugin-ai` | — | #17594 (spec agreed by a maintainer) |

The first-pass report's other items (webhook HMAC base64 #22099, webhook UI key #23417, flowable retry #19831, logs memory #20936, pause/resume cluster, realtime trigger lock #17988, `SecretFunctionTest` #21375, OSS secrets #24026, partial replay #20244) are still valid. They are left out of the 25 to keep the matrix about the boundary theme, and remain P2 or watch.

---

## 5. Scoring matrix

**Criteria,** scored 1–5:

| Code | Criterion |
|---|---|
| I | demonstrated user impact |
| S | severity of the correctness or reliability problem |
| E | strength of source evidence |
| D | evidence of user demand |
| A | upstream acceptance likelihood |
| F | feasibility |
| T | testability |
| R | reuse across Kestra features |
| AP | relevance to AppPort |
| FD | relevance to FeltDB |

**Weighting:** I, S, E, D, A, F, T and R each count 1, giving the **Kestra score (out of 40), the only number that ranks**. AP and FD are shown and **weighted 0**, so they cannot lift a rank.

**Priority classes:**

- **P0:** a proven defect.
- **P1:** a high-value capability with credible demand.
- **P2:** useful, but with weaker demand or larger scope.
- **Watch:** blocked, or too little evidence.

| # | I | S | E | D | A | F | T | R | **Kestra /40** | AP | FD | Class |
|---|---|---|---|---|---|---|---|---|---|---|---|---|
| K2 504 with ids | 4 | 3 | 5 | 3 | 4 | 5 | 4 | 4 | **32** | 4 | 0 | P0 |
| K4 Idempotency | 5 | 4 | 5 | 4 | 3 | 3 | 4 | 4 | **32** | 5 | 1 | P1 (blocked: not ready) |
| K1 Webhook/subflow FAILED | 3 | 4 | 5 | 1 | 5 | 5 | 5 | 3 | **31** | 3 | 0 | **P0** |
| K7 LocalStorage atomic | 3 | 4 | 5 | 1 | 4 | 5 | 5 | 4 | **31** | 0 | 3 | P0 |
| K3 MCP timeout truth | 4 | 3 | 5 | 2 | 3 | 5 | 5 | 3 | **30** | 4 | 0 | P1 (tested contract: ask first) |
| K5 Webhook empty 500 | 3 | 3 | 4 | 1 | 4 | 4 | 4 | 3 | 26 | 3 | 0 | P0 (after K1) |
| K6 Missing processed events | 3 | 3 | 3 | 1 | 4 | 4 | 4 | 3 | 25 | 2 | 0 | P0 (kill path verified) |
| K11 Resume by key | 4 | 2 | 4 | 4 | 3 | 3 | 4 | 3 | 27 | 2 | 0 | P1 (blocked) |
| K13 Poison messages | 5 | 4 | 3 | 5 | 1 | 2 | 3 | 4 | 27 | 0 | 1 | Watch (`not_planned`) |
| K9 `wait=true` bounded | 4 | 3 | 3 | 1 | 3 | 3 | 4 | 3 | 24 | 3 | 0 | P1 |
| K10 Resubmission bound | 4 | 4 | 3 | 2 | 3 | 3 | 3 | 3 | 25 | 2 | 0 | P1 |
| K8 Event before commit | 3 | 4 | 3 | 1 | 3 | 2 | 3 | 4 | 23 | 1 | 1 | P1 (needs design) |
| K12 KV conditional | 3 | 3 | 4 | 3 | 2 | 3 | 4 | 3 | 25 | 1 | 4 | Watch (after #23238) |
| K14 409 for everything | 2 | 2 | 4 | 1 | 3 | 3 | 4 | 3 | 22 | 2 | 0 | P2 |
| K15 CrudEvent timing | 3 | 2 | 4 | 1 | 2 | 2 | 3 | 5 | 22 | 1 | 1 | P2 (a shared creation service) |
| K17 Retry jitter | 3 | 2 | 4 | 3 | 4 | 4 | 4 | 3 | 27 | 1 | 0 | P2 |
| K18 Purge defaults | 4 | 4 | 5 | 1 | 2 | 4 | 5 | 2 | 27 | 0 | 0 | P2 (breaking; documented) |
| K19 Purge ordering | 3 | 3 | 3 | 3 | 3 | 3 | 3 | 2 | 23 | 0 | 1 | Support #23929 |
| K16 Kill success | 3 | 3 | 3 | 2 | 3 | 4 | 3 | 2 | 23 | 1 | 0 | Watch |
| K21 Duplicate task runs | 4 | 3 | 4 | 2 | 2 | 3 | 3 | 3 | 24 | 2 | 0 | Watch (team) |
| K20 Lost end event | 3 | 4 | 3 | 3 | 2 | 2 | 2 | 2 | 21 | 0 | 0 | Watch (team) |
| K22 Lock fencing | 3 | 3 | 3 | 1 | 2 | 2 | 2 | 4 | 20 | 0 | 1 | Watch |
| K25 AIAgent logs | 3 | 1 | 3 | 3 | 4 | 5 | 4 | 2 | 25 | 1 | 0 | P2 (plugin) |
| K23 Restart revision | 2 | 2 | 3 | 1 | 2 | 4 | 4 | 1 | 19 | 0 | 0 | Watch (deprecated) |
| K24 Broadcast cleaner | 2 | 2 | 2 | 2 | 2 | 3 | 3 | 2 | 18 | 0 | 0 | Watch |

**Why K1 leads despite sharing a score with K2 and K4.**

- K4 is gated by "not ready".
- K2 and K1 are both P0, but K1 is a *wrong answer* (success for a failure), whereas K2 is an *incomplete* answer (a timeout without an id).
- K1 also has an existing in-code pattern to follow (the API's `FAILED` mapping), so its acceptance score is the highest.
- K7 is equally clean but affects only the local storage backend.

---

## 6. Source-level evidence for the top five

### 6.1 K1: Webhook and `subflow()` ignore FAILED

| Step | Code | Evidence |
|---|---|---|
| Emit, then wait for a terminal outcome | `AsyncOperationWaiter.submit` (`:47-59`) filters on `isTerminal()` | `FAILED` is terminal (`AsyncOperationProcessedEvent.java:37-39`) |
| The executor fails a create | `handleCreate` (`ExecutionCommandMessageHandler.java:223-258`): any exception (for example `FlowNotFoundException` when the flow was deleted or disabled after the webhook resolved it, or a persistence error) is logged as "ignoring command", then outcome `FAILED` | [SRC] |
| The webhook ignores it | `Webhook.java:316-317`: `.flatMap(__ -> …)` goes on to build the response (`:318-324`) or follow the execution (`:327-339`) whatever the outcome | [SRC] |
| `subflow()` ignores it | `ExecutionService.emitCreateAndAwait` (`:1727-1748`) calls `.block(...)` and drops the result; `runAndWait` then polls `findById` until its timeout | [SRC] |
| The API does it right | `awaitBlockingAction`: `if (processed.outcome() == FAILED)` throws `HttpStatusException(CONFLICT, "Failed to execute action … Cause: …")` | [SRC] |

**Kill-switch edge.** `persistNewExecutionWithKillSwitch` returning empty leaves the outcome `SUCCEEDED` with no execution (`:233-236`) [SRC]. That may be intended kill-switch semantics. It is an open question, not part of K1.

### 6.2 K2: 504 without ids

- `awaitBlockingAction` (`ExecutionController.java:3483` onward) maps `TimeoutException` to `GATEWAY_TIMEOUT` "Operation timed out waiting for state transition" [SRC].
- `executionId` is a parameter of that method, and the `operationId` is generated inside `submit`. Neither is put in the response [SRC].
- The emitted command is not withdrawn [SRC].

### 6.3 K3: MCP timeout

The source is in §3 A. The existing test pins `isError: true` and the generic text [TEST-SRC]. The improvement is the true text plus the id, with no change to `isError`.

### 6.4 K4: Idempotency, as the plan to offer on #23902 [PROP]

- **The table.** `execution_idempotency(key PK = tenant|namespace|flow|key, execution_id, created_at, expires_at[, request_digest])`, written with the lock repository's insert-or-ignore (`AbstractJdbcLockRepository.java:38-60`), with migrations for H2, PostgreSQL and MySQL.
- **Reserve** in `doCreateExecution` *before* `readExecutionInputs` (`:1091` onward), keyed to the id the webserver has already minted.
- **The duplicate path** answers the existing execution with `Idempotency-Replayed: true`. If it is not yet created within the wait, it answers 409 with the id.
- **Takeover** of a reservation whose execution never appeared after a creation timeout uses a conditional update.
- **Expiry** goes in a cleaner, and `PurgeExecutions` frees the keys of purged executions.
- **Webhook `idempotencyKey`** comes in a second PR.
- **Elasticsearch** is Enterprise.
- **Payload digest** is a question for the maintainers (§3).

### 6.5 K7: LocalStorage non-atomic overwrite

- `LocalStorage.putFile` (`:249-267`) opens `new FileOutputStream(file)` on the final path (`:261`), so a failed stream truncates the previous content [SRC].
- The same class moves files with `ATOMIC_MOVE` (`:332`) [SRC], so the fix (write a temp file in the same directory, then atomically move it) follows a local precedent.
- #23238 avoids this for KV by writing a new file per put [ISSUE]. Namespace files and other overwrites keep the exposure [INF].

---

## 7. Issue and PR links, with maintainer signals

All links are `https://github.com/kestra-io/kestra/issues/<n>` (PRs redirect).

| Item | Signal |
|---|---|
| #23902 idempotency key | Open; `area/backend`, `kind/customer-request`; "not ready for contributions" banner; 0 comments; author marco-comi (many `customer-request` issues; role not verified). Detailed spec with acceptance criteria. |
| #7416 earlier idempotency request | Closed "completed" on 2025-02-16; 1 comment (unread). |
| #23887 resume by business key | Open; `customer-request`; not ready; 1 comment. |
| #23946, #21077 KV | Open; `area/backend`. |
| PR #23238, #23287, #24102 (maxwo) | Open: KV write-path rework, with an EE counterpart (`kestra-ee#13771`), so the author has Enterprise access [INF: Kestra team]. PR #24102 records a reproduction on Postgres with 5–50 concurrent writers. |
| PR #24137–#24139 (loicmathieu) | Merged 2026-12-23: reads through metadata. |
| #23912, #19774 (loicmathieu) | Open; team-authored. #23912 is not ready. |
| #23937 MCP approval | Open; not ready. |
| #22700, #22702 outside RFCs | Closed the same day they were opened; #22702 `not_planned`. |
| PR #22412 (ammeek) | Merged: execution recovery tools for the platform MCP server. |
| PR #22633 | Merged: MCP SDK upgraded to 2.1.0 (now 2.2.0 in `platform/build.gradle`). |

**Contribution rules:**

- **Issue first:** comment and wait for assignment; issues with the "not ready" banner are not to be worked on.
- **PR format:** the PR template is mandatory (it "may be automatically closed" otherwise); Conventional Commits with a single scope, rebased on `develop`; tests that can fail.
- **Run the right tests:** the touched modules' tests, and `H2RunnerTest` when the executor changes.
- **Authorship:** no CLA, only a 100%-authorship statement.

Sources: `.github/CONTRIBUTING.md`, `.github/pull_request_template.md`, `AGENTS.md`.

---

## 8. Proposed first contribution: K1, in exact terms [PROP]

**Scope `executions`. Title:** `fix(executions): fail webhook and subflow() when the executor fails to create the execution`.

**Files to change:**

| File | Change |
|---|---|
| `core/src/main/java/io/kestra/core/services/AsyncOperationWaiter.java` | Add a small `Mono<AsyncOperationProcessedEvent> submitExpectingSuccess(...)` (or a static `requireSucceeded` mapper) that turns `FAILED` into an exception carrying `processed.error()`. This reuses the API's semantics. |
| `core/src/main/java/io/kestra/core/services/WebhookService.java` (`startExecution`, `:246`) | Map `FAILED` to an error. |
| `core/src/main/java/io/kestra/plugin/core/trigger/Webhook.java` (`:316-350`) | A `FAILED` create gets a non-2xx response. Which status (500, or 503 when the flow is unavailable) is **a question for the maintainers**. |
| `core/src/main/java/io/kestra/core/services/ExecutionService.java` (`emitCreateAndAwait`, `:1737-1748`) | Throw on `FAILED`, so `runAndWait` fails fast with the executor's message instead of polling until its timeout. |

**Tests:**

1. **Webhook unit test.** `WebhookService.startExecution` returns a `FAILED` event; `Webhook.evaluate` must not return 2xx. **This fails today.**
2. **`ExecutionService.runAndWait` with a `FAILED` confirmation.** It throws promptly, with the executor's error. **This fails today:** it waits for the full timeout.
3. **A regression guard.** A `SUCCEEDED` create keeps today's webhook response and `subflow()` result.
4. **Integration** (`@KestraTest(startRunner = true)`, H2). A webhook whose flow is disabled or deleted between evaluation and create, if it can be made deterministic. Otherwise rely on 1–3.
5. **`H2RunnerTest`**, if anything executor-side changes. It should not.

**Compatibility.** Behaviour changes only for failures that were reported as successes.

**What must happen before implementation:**

1. **Reproduce.** Write tests 1 and 2 locally against `ff12b65` (Java 25 plus Gradle) and watch them fail. Until then, K1 is source-verified, not reproduced.
2. **Get authorization from you** to open a Kestra bug issue with that reproduction, and to offer the fix.
3. **Wait for triage and assignment,** per CONTRIBUTING.

---

## 9. AppPort capability transfer matrix

| AppPort capability | Implementation and tests | Reusable pattern? | Informs, in Kestra | Vendor-neutral upstream convention? |
|---|---|---|---|---|
| Outcome classification: succeeded, rejected, failed, **unknown** | `@appport/protocol` `invocation.ts` (`classifyOutcome`, `OUTCOME_UNKNOWN_REASONS`); outcome-classification 7, handler-outcome-unknown 4 | Yes | K1, K2, K3, K5: say *which* outcome, and never report an unknown as a failure | **Yes, but only as an idea:** "a timeout is unknown, not failed, and carries the id". Kestra expresses it in its own ProblemDetails; no AppPort vocabulary is needed. |
| Idempotency: key bound to its request, atomic claim, takeover, stored-answer replay | `@appport/core` `idempotency.ts`; claims 28, binding 22; `runIdempotencyStoreConformance` | Yes | K4; the payload-digest question | The `Idempotency-Key` header is already an industry convention. Nothing AppPort-specific to propose. |
| Reconciliation ("what happened to my call") by id or key | `@appport/core` `reconciliation.ts`; actions tests | Yes | K2: a 504 that carries the id lets the client ask `GET /executions/{id}`; with K4, a replay by key | No: Kestra's GET by id is the native form |
| Effects lifecycle (begin, then succeeded/failed/unknown; unknown never retried) | `@appport/core` `providers.ts`; providers 23, actions 11 | Partly | K10, K21 (resubmission of work that may have run) | **No useful transfer now.** Kestra's task model has no effect boundary, and adding one is far beyond a contribution. |
| Approvals enforced at invocation | `@appport/core` `enforceApprovals` | Partly | #23937 (agents told about approvals) | No: Kestra has its own Approval task |
| Capability discovery and MCP projection | `@appport/mcp`, `@appport/integration` | — | **No transfer.** Kestra ships its own MCP server; duplicating it is excluded. | — |
| Resumable event log (cursor) | `@appport/core` `event-log.ts`; 18 tests; memory only | — | **No demand found** in Kestra issues (searched execution event streams, audit feeds and outbound notifications) | — |
| Capability search across protocols (AppPort Search, `rkendel1/agent-search`) | 0.1.0; 366 of 368 tests pass, 2 skipped | — | **No Kestra relevance found.** It is a discovery service, not an execution concern. | — |

There is no JVM AppPort code, so every transfer is semantic, never a dependency [SRC].

---

## 10. FeltDB capability transfer matrix

| FeltDB capability | Implementation | Maturity | Transferable concept | Verdict for Kestra |
|---|---|---|---|---|
| Revision-aware, conditional writes (`__version`, `updateIfVersion`, `compare_and_set_json`, `insert_if_absent`) | JS `@feltdb/core`; Rust `crates/feltdb/src/lib.rs` | Implemented, with about 1,206 inline Rust tests (not run here) | "The commit point is a conditional metadata update" | K12, **after** #23238: native, on Kestra's own metadata table |
| Atomic multi-record transactions with an id bound to a payload hash (`duplicate: true` on retry) | Rust `apply_atomic_transaction*` (`lib.rs:4361-4523`) | Implemented | Request-bound idempotency | Supports the payload-digest question on K4 |
| Commit attribution kept forever; provenance and history routes | Rust `commit_archive.rs`, server `/provenance` | Implemented | Mutation history | **No Kestra demand found;** Kestra keeps execution history in its own tables |
| SSE events resumable by `Last-Event-ID` | Rust server `main.rs:19203-19260` | Implemented | Cursor-resumable change feeds | No demand found (see §9) |
| Durability modes; crash recovery of a torn tail | Rust `DurabilityMode`, `LogRecovery` | Implemented; **power-loss durability "unproven"** per its own README | Write-then-publish ordering | Already adopted independently by #23238 (value first, metadata after) |
| Embedded workflows, triggers, cron, agents | JS and private Rust modules | Experimental or internal per README | — | **Unsuitable:** it overlaps Kestra's own domain |
| Server distribution | `npx feltdb server` falls back to `cargo run`; no prebuilt binaries | Incomplete | — | **Unsuitable as a dependency**, which is not proposed in any case |

**No FeltDB backend or dependency is recommended for Kestra.**

---

## 11. Upstream engagement sequence

Every external step is **for the user to authorize**. Nothing has been posted.

1. **K1:** reproduce locally, then open one bug issue (`bug.yml`) with the failing tests. Offer the fix. Draft text for the issue:

   > *"Webhook trigger and `subflow()` report success or timeout when the executor fails to create the execution. `Webhook.java:316` ignores the `AsyncOperationProcessedEvent` outcome from `WebhookService.startExecution`; when `handleCreate` fails (e.g. `FlowNotFoundException`), the webhook answers as if the execution started. `ExecutionService.emitCreateAndAwait` drops the outcome too, so `subflow()` polls until its timeout. The API path maps `FAILED` to 409. Proposed: the same mapping at both sites. Reproduction tests attached. May I take it?"*

2. **K2:** after K1 is triaged, a second issue: a 504 from `awaitBlockingAction` should carry `executionId` and `operationId`. Cite #23902's 504 motivation.
3. **K3:** comment on #23937, or open an issue, asking whether the MCP timeout result may keep `isError` but say "still running" and include the execution id. That requires updating `McpToolControllerRunnerTest:203`.
4. **K4:** comment on #23902 with the §6.4 plan, the Elasticsearch caveat, and the payload-digest question. Wait for the banner to be removed.
5. **K12:** after #23238 merges, propose `If-Match` revisions for #23946.

---

## 12. Classification summary

| Item | Status |
|---|---|
| K1, K2, K5, K7, K16, K18, K6's kill path, K9's waits, K11's building blocks, §3 A/B/C | **Verified in source** |
| K3's current behaviour | **Asserted by an existing test** (read, not run) |
| K4, K11, K12, K13, K17 | **Reported in issues** |
| K6's lock path, K8, K9's exception mapping, K10, K19–K24 | **[DISC]**: found by the discovery pass with lines, not re-read by me |
| MCP Java SDK 2.2.0 support for the Tasks extension | **Unverified** |
| Every runtime consequence | **Unverified** (Kestra not built or run) |
| All contributions | **Proposed**, none implemented |

---

## 13. Risks, dependencies and open questions

**Risks and dependencies:**

- **K1 may be rarer in practice than in code.** A create fails only on exceptions. The defect is real, but the frequency is unknown.
- **K1 needs a build to reproduce.** Reproduction needs Java 25 and Gradle (not done).
- **The team may already own these.** #23902, #23887 and #23912 are team-authored and may be in progress internally.
- **#23238 can change.** It may change shape before merging, and K12 depends on it.
- **The MCP SDK version may decide K3's shape.** If 2.2.0 supports MCP Tasks, the maintainers may prefer a task-based long-running tool over K3's text change.

**Open questions:**

- the kill-switch empty create reported as `SUCCEEDED`;
- the unread comment on #7416;
- the role of marco-comi.

---

## 14. 30-day sequence (pending authorization at each external step)

| Days | Work |
|---|---|
| 1–3 | Set up Java 25 and Gradle. Build `core` and `webserver`. Write K1's tests 1–2 and K2's controller test against `ff12b65`, and confirm they fail. Check MCP SDK 2.2.0 for Tasks support. |
| 4 | **If authorized:** open the K1 issue with the reproduction. |
| 5–10 | Wait for triage. Prepare the K1 branch locally (no PR until assigned). If assigned, open the PR following the template, `H2RunnerTest` included. |
| 10–15 | Address review. **If authorized:** open the K2 issue citing #23902. |
| 15–20 | **If authorized:** the K3 question on #23937. Prepare K7 (atomic `LocalStorage`) as a small, separate fix: issue first. |
| 20–30 | **If authorized:** comment on #23902 with the plan. Track #23238. Re-check the "not ready" banners. |

---

## Final decision

**The single best next contribution: K1.** The Webhook trigger and `subflow()` should treat a FAILED execution-create as a failure.

**Why it is worth doing.** It fixes a wrong answer, not a missing feature. Today a webhook caller can be told an execution started when it was never created, and `subflow()` reports a timeout instead of the real cause. Both mislead users and automation at Kestra's most-used boundary.

**The evidence:**

- `Webhook.java:316-317` discards the outcome.
- `ExecutionService.java:1737-1748` drops it.
- `ExecutionCommandMessageHandler.java:223-258` produces `FAILED` on any create exception.
- `AsyncOperationProcessedEvent` treats `FAILED` as terminal.
- `ExecutionController.awaitBlockingAction` already maps `FAILED` to 409.
- No test asserts the current webhook behaviour.

**The exact change:** a `FAILED`-to-error mapping in `AsyncOperationWaiter` (or a small helper), used by `WebhookService.startExecution` and `ExecutionService.emitCreateAndAwait`, with the tests listed in §8.

**Before implementation begins:**

1. Reproduce it with failing tests on a local build.
2. Get your authorization to open the issue.
3. Wait for Kestra's triage and assignment.

**Next two:**

- **K2:** a 504 from blocking actions carries the execution and operation ids. It complements #23902 without waiting for it.
- **K3:** the MCP tool timeout says "still running" and returns the id, after asking the maintainers because a test pins today's text.

**What would change this recommendation:**

- If maintainers say the webhook behaviour is intended, or the reproduction shows `FAILED` cannot reach the webhook in practice: K2 first.
- If #23902 is marked ready: K4 overtakes, as the highest-value item, with K1 and K2 as warm-ups.
- If #23238 merges: K12 becomes a cheap follow-up.
- If MCP SDK 2.2.0 supports Tasks: K3 becomes a design discussion about task-based tools rather than a text fix.
