# AppPort × Cua: capability integration assessment

Status: **assessment and decision**, 2026-12-28. The implementation is in this directory (see `CUA-INTEGRATION.md`); the evidence is in `CUA-INTEGRATION-PROOF.md`.

**Sources:**

- trycua/cua at `7b45c0f` (2026-12-28), shallow clone, read statically.
- The npm and PyPI registries, on the same day.
- rkendel1/appport `b4f2e4a` and rkendel1/appport-services `b71403f`.

**Labels:**

- **[SRC]** read in source.
- **[RUN]** observed by running the published package here.
- **[REG]** registry metadata.
- **[DOC]** the project's documentation, not verified.
- **[AGENT]** reported by a research pass over the clone, with file paths, and not re-read line by line by me.

---

## 1. Conclusion

**There is a real integration, and it needs no new package, server, transport or Cua change.**

Cua agents and applications already use other people's tools in one way: MCP. AppPort already serves any application's capabilities over MCP through `@appport/mcp`, its released projection. Connecting the two is configuration plus a host, and the host is about 100 lines composing published AppPort packages.

What AppPort brings that Cua does not have:

- capabilities that are **not computer use** (here: devices on an MQTT broker), with typed schemas;
- **authority that stays with the provider**: per-capability permissions, the provider's own agent rule, and approvals checked at invocation;
- **outcomes that never invite a blind retry**: idempotency and unknown outcomes.

Cua's own approval model auto-approves an agent's tool calls inside a Space (§2.5), so AppPort's enforcement is what protects a consequential act reached through Cua.

**The proof** (`test/cua.test.mjs`, 8/8):

- A Cua application uses `connectMcp` from `@trycua/cua` 0.36.8.
- It discovers, inspects and invokes a real `@appport/physical` 0.2.1 provider, over a real Mosquitto broker to simulated devices.
- The provider's errors come back structured; credentials stay out of everything a model could see.
- Read, advise and actuate are each gated by the provider.
- An actuation needs the operator's approval and then happens once.

**The limits are real and are stated, not worked around:**

1. **Consequential AppPort capabilities need an idempotency key, and approvals need an `approvalRef`.** Over MCP both travel only in the tool call's `_meta`.
   - A Cua *application* sends them.
   - An off-the-shelf harness agent (Claude Code, Codex, … run by `cua agent run`) almost certainly cannot. [INFERENCE: the model chooses arguments, not `_meta`; not tested against a harness.]
   - So through a harness, reads work and consequential capabilities are refused. That is safe, but it limits what an agent can do.
2. **`cua agent run --mcp NAME=URL` has no way to set a header** [RUN: `cua agent run --help`, CLI 0.36.8]. A provider that authenticates callers can be attached to a run only through the SDK's `AgentRunMcpServer.headers`.
3. **The agent-run runtime is source-available, not MIT.** The client code is MIT, but a run is a process of `cua-spacesd` in the guest, which is FSL-1.1-MIT [AGENT, `libs/cua/crates/cua-agents/src/runs.rs`, `libs/cua-spacesd/Cargo.toml`]. The proof uses only MIT Cua code.
4. **A real harness run was not executed here.** It needs a model credential and a `cua-spacesd` sandbox image (§7).

**FeltDB is not added.** There is no concrete need that Cua or AppPort's existing interfaces leave unmet (§6).

---

## 2. Cua today

### 2.1 Packages

| Package | Source | Released | Licence | Notes |
|---|---|---|---|---|
| `@trycua/cua` (TypeScript SDK) | `libs/cua/typescript`: a UniFFI binding of the Rust crate `libs/cua/crates/cua-sdk`, with native code in per-platform optional packages | **0.36.8**, 2026-12-28 [REG, RUN: installed and loaded on linux-x64] | MIT | Exports `connectMcp`, `mcpHeaders`, `AgentRunMcpServer`, `AgentRunOptions`, `embedded`, … (393 exports) [RUN]. Bin `cua` [RUN: `cua 0.36.8`]. |
| `cua` (Python SDK) | `libs/cua/python`, same Rust core | 0.35.14 on PyPI (repo 0.36.8) [REG, AGENT] | MIT | One minor version behind npm |
| `cua-sandbox` (Python) | `libs/python/cua-sandbox` | 0.10.2 (repo 0.11.18) [REG, AGENT] | MIT | High-level `Sandbox`, `Image` |
| Cua Driver (`cua-driver`, `@trycua/cua-driver`) | `libs/cua-driver` (Rust) | 0.87.0 [REG, AGENT] | MIT | Native desktop control, and its own MCP server |
| Deprecated: `cua-agent`, `cua-computer`, `cua-computer-server`, `cua-core`, `cua-mcp-server`, `@trycua/computer`, `cuabot` | removed from the repo | last releases 2026-01 to 2026-10 [REG, AGENT] | — | "No longer maintained" (`docs/content/docs/cua-sdk/guides/cua-cloud-ended.mdx`) [DOC]. **Cua Cloud ended 2026-10-18.** |

### 2.2 Driver

- **Platforms:** macOS, Windows, and Linux (X11, Wayland by compositor) [DOC, AGENT].
- **Operations:** apps, windows, accessibility state, click, type, keys, scroll, drag, clipboard, browser (CDP), sessions and recordings. By default `cua-driver mcp` exposes three consolidated tools: `apps`, `computer`, `browser` [DOC, AGENT].
- **Execution modes:** `Embedded`, `Daemon`, `PrivateWorker`, `Remote`; sessions with a 5-minute idle TTL [AGENT, `cua-driver-sdk/src/lib.rs`].
- **Errors:** typed `DriverError`, and action results with `effect: confirmed | unverifiable | suspected_noop | partial | refused` [AGENT].
- **Permissions:**
  - Seven narrowing layers, up to `bounded` and `unrestricted` modes [DOC `cua-driver/guides/permissions.mdx`].
  - On macOS the grants belong to `CuaDriver.app`.
  - Embedders decide through `DriverAuthorizationHost` [AGENT].

**This is the computer-use infrastructure the brief says not to duplicate, and nothing here does.**

### 2.3 SDK runtime

- **Connection:** `Cua.embedded()` runs in your process; `Cua.connect()` talks to `cua daemon` over `~/.cua/cua.sock` [AGENT, `libs/cua/README.md`].
- **Sandboxes:** local engines (Docker or Podman with gVisor, QEMU, Lume, microVMs), your own cloud, or `direct:host:port` [DOC].
- **No agent loop:** "The Cua SDK has no agent layer… Nothing here calls a model" [DOC `cua-sdk/guides/own-harness.mdx`, AGENT]. Agents are external harnesses run over ACP: `sandbox.agents().run(harness, prompt, options)` and `cua agent run` [AGENT, `cua-sdk/src/native/agents.rs`].

### 2.4 MCP

**Cua serves MCP:**

- `cua-driver mcp`, over stdio.
- `cua mcp` / `cua daemon mcp`, over stdio and streamable HTTP. It serves the Spaces contract of 124 tools, with `listChanged: false` and permission filters [AGENT].

**Cua consumes MCP in exactly two places:**

1. **Agent runs.**
   - `AgentRunOptions.mcpServers: AgentRunMcpServer[]`, each `{ name, url?, headers, command?, args, env }` [RUN: typings; constructed here].
   - Headers are documented as "secrets allowed: they travel like env keys", kept out of `run.json`, and redacted [AGENT, `runs.rs`].
   - CLI: `--mcp NAME=URL | NAME=cmd:…`, with no header option [RUN].
   - The **harness** discovers and namespaces the tools. Cua does not call `tools/list` [AGENT, `runner/acp-runner.mjs`].
2. **`connectMcp(config)`**, an MCP client helper.
   - It hands `{ url, headers }` to the official `@modelcontextprotocol/client` (an optional peer dependency) and refuses redirects [SRC `libs/cua/typescript/src/mcp.ts`].
   - It is documented for MCP services inside a sandbox (`sb.mcpConfig(service)`), and takes any endpoint [SRC, RUN].

**There is no plugin registry for third-party tools in Cua.** `ToolExtension` / `SpacesExtension` are compile-time Rust seams for Cua's own builds [AGENT, `cua-spaces/src/mcp/mod.rs`, `cua-spaces/src/extension.rs`].

### 2.5 Spaces (FSL-1.1-MIT)

**Architecture:**

- `cua-spacesd` runs in each Space, on gRPC and HTTP port 3211, including `/mcp`.
- The relay uses yamux over WSS.
- Threads carry `@mention` tasks.

**Approvals** go through `thread_post` (`approval` and `answer`), and `rights.approve` decides who may answer. [AGENT, `docs/content/docs/spaces/reference/threads.mdx`]

**Inside a Space, an agent's tool calls are auto-approved** ("the Space is the sandbox"). "Ask first" applies to actions that leave the Space, starting with GitHub push [AGENT, `spaces/guides/agents-in-a-space.mdx`, `acp-runner.mjs`]. **A call to an outside MCP tool is therefore not approved by Cua.** The provider's own authority is the only check, which is why the proof enforces approvals in AppPort.

### 2.6 Security

- **Isolation:** container (gVisor), VM or microVM.
- **Driver policy:** as in §2.2.
- **Run secrets:** kept out of argv, logs and run files.
- **Keyvault (FSL):** each use is approved with Touch ID or a password.
- **Machine seal (FSL):** secrets are sealed to a pinned key.
- **Site login:** never shows the password to the model.

[AGENT, DOC]

### 2.7 Licensing [SRC `legal/LICENSING.md`, `LICENSE.md`, per-directory LICENSE files]

| Licence | What |
|---|---|
| **MIT** (root default) | The SDK (`cua-sdk`, `@trycua/cua`, `cua` Python, `cua-sandbox`), the `cua` CLI and `cua daemon`, `cua-agents` (the run *client*), `cua-spaces` (the contract client), all of Cua Driver, Lume, cua-bench |
| **FSL-1.1-MIT** (source-available; becomes MIT later) | All of Cua Spaces: `libs/cua-spacesd` (the guest daemon and relay), `cua-spaces-ext`, `-ffi`, `-cli`, `-cluster`, `-app-core`, the apps. Also `cua-keyvault`, `cua-machine-seal`, teleport, volume, media and streaming, and `cua-driver-bench` |
| **AGPL-3.0-or-later** | `libs/python/som` |
| AGPL-3.0-only (model) | an optional OmniParser model in `cua-perception` |

- **Contributing** requires the Cua CLA (`legal/CLA.md`).
- **Non-FSL code must not depend on FSL code**; CI checks this (`scripts/check-license-direction.py`) [AGENT].

---

## 3. AppPort today

| Capability | State | Evidence |
|---|---|---|
| Protocol, core runtime, server, client, SDK, authorization, schema, testing | **Released** (`@appport/protocol` 1.9.1, `core` 1.17.0, `server` 1.6.1, `client` 1.3.1, `sdk` 1.17.0, `authorization` 1.4.2, `schema` 1.2.4, `testing` 1.7.5) | npm [REG] |
| MCP projection: capabilities as tools, events as subscribable resources, invocation context in `_meta` | **Released** (`@appport/mcp` 1.5.7, `@appport/mcp-bridge` 1.0.1) | npm [REG]; used here [RUN] |
| Approvals enforced at invocation (`enforceApprovals`, `integration.approval.required`, `approvalRef` resolved by an `ApprovalVerifier`) | **Released** (core 1.17.0, authorization 1.4.2) | used here [RUN] |
| `@appport/physical` (devices over MQTT and HTTP, typed per-resource tools) | **Released, 0.2.1** (2026-12-28). *Correction:* my earlier connectivity and Home Assistant documents called it unreleased. | npm [REG]; used here [RUN] |
| Home Assistant adapter and snapshot (`@appport/physical` 0.3.0) | **Implemented, merged, unreleased** (rkendel1/appport-services#89) | tests 73/73 plus live 8/8 |
| `@appport/imessage` 0.1.0, `slack`, `stripe`, `google-calendar`, `microsoft-calendar`, `prodigi` 0.1.1 | **Released**, early (0.x). Each needs the external account or bridge it integrates. | npm [REG] |
| `@appport/feltdb` (the `org.appport.durable-state` provider) | **Implemented, unreleased.** It waits for `@appport/testing` 1.8, which is unpublished. `@feltdb/core` 0.29.0 *is* now published (2026-12-28, MIT). | `providers/feltdb/README.md`, npm [REG] |
| `@appport/services`, `@appport/runtime` | Released 0.28.0, 0.27.0 | npm [REG]; not used here |
| Activepieces piece (`@appport/piece-appport`) | Released 0.1.0 | npm [REG] |
| Python AppPort client | **Missing.** Only spec-only Python examples exist (`appport/examples/independent-python-*`). Nothing is on PyPI. | [REG, SRC] |
| `@appport/transports` | Not published (internal to the monorepo) | [REG] |

All AppPort packages are Apache-2.0. None depends on AppBoundry, AuthBoundry, FeltKit, Org EVE or FeltDB (`physical`, `mcp`, `core`, `authorization` and `protocol` checked through this package's lockfile, test 8).

---

## 4. The four approaches

| | Approach | Verdict | Why |
|---|---|---|---|
| **A** | AppPort as an external capability provider | **Yes, with C** | The provider runs on its own and nothing in it knows Cua. This host serves it to any MCP client. Native AppPort clients (`@appport/client`, the Activepieces piece) would need the same application also served by `@appport/server`, which is one more listener and was not done here. |
| **B** | A Cua SDK adapter | **No** | The Cua SDK has no agent loop and no tool registry to adapt to (§2.3, §2.4). In Python it would also mean writing the first Python AppPort client (§3). Both are new abstractions with nothing to plug into. |
| **C** | AppPort through MCP | **Yes: the integration itself** | Cua consumes MCP (`mcpServers` on runs, `connectMcp`), and AppPort serves MCP (`@appport/mcp`, released). There is no second server, transport, or adapter. |
| **D** | Cua as an AppPort provider | **No** | Wrapping Cua Driver's operations as AppPort capabilities would duplicate Cua's MCP surface and its seven-layer permission model (§2.2). It is exactly the "another Cua" the brief excludes. If an AppPort host ever needs computer use, it can consume `cua-driver mcp` as any MCP client does. |

### Overlap

- **Overlap:** none in computer use, since AppPort has none. Both projects speak MCP; AppPort *serves* it, and Cua *consumes and serves* it, with the same official SDKs on both sides.
- **Complementary:**
  - Cua's approvals stop at the Space's edge, and AppPort's are enforced by the provider.
  - Cua's run records describe the run; AppPort's call records describe each external effect.

---

## 5. The recommended boundary

```
Cua application or agent run ── MCP (Streamable HTTP, bearer token in a header) ──► AppPort host
   @trycua/cua connectMcp,                                                            @appport/mcp
   or AgentRunOptions.mcpServers                                                       @appport/core (authorize, approvals, idempotency)
                                                                                       an AppPort provider (here @appport/physical) ──► the world
```

- **Cua side:** nothing to install beyond `@trycua/cua` and its optional MCP peer. It is configured like any MCP server.
- **AppPort side:** an ordinary AppPort host. The one integration decision is how a bearer token becomes an AppPort session: `context()` in `createMcpHandler`.
- **Deliverable:** a documented, tested integration example. It is **not** a package, because nothing in it is reusable beyond the 100-line composition each operator writes for their own provider and tokens.

**Follow-ups on the AppPort side,** which would make harness agents first-class (not done; each needs a design decision):

1. Let `@appport/mcp` take the idempotency key from a declared tool argument as well as from `_meta`, when the host opts in, for MCP clients whose model cannot set `_meta`. A key the model chooses is weaker than one the client derives, and the design must say so.
2. Let a host map an approval to a principal and capability without the caller naming it, for example an approval issued "to agent X for capability Y for 10 minutes", resolved by the authorizer from the principal. That would let a harness agent act once a person has approved, without carrying a reference.

**Follow-up on the Cua side,** as an issue only (CLI changes need an RFC there): `cua agent run --mcp` could accept headers from the environment, as `--env-from-host` does for provider keys. See `CUA-UPSTREAM-PLAN.md`.

---

## 6. FeltDB

| Candidate use | Already covered by | Verdict |
|---|---|---|
| Durable execution records of external effects | AppPort's `ExternalCallRecorder` interface; the host supplies a durable one. The proof uses the memory recorder. | A durable recorder would be valuable for a long-lived host. That is AppPort host infrastructure, not this integration, and there is no FeltDB-backed recorder today (`@appport/feltdb` implements the durable-*state* contract, not the recorder). |
| Task evidence, run history, cross-session agent state | Cua: `run.json`, the run event log, and journals in durable mode [AGENT] | Do not duplicate Cua's records |
| Device readings and events | The application's own store (resources-1 §8) | Not this integration's |
| Recoverable workflows | Neither side needs them for this proof | — |

**Not added.** Nothing in this integration has a durable-state requirement that the existing interfaces leave unmet. Revisit when an operator runs the host long-lived and needs `appport.invocation.status@1` to survive restarts; that work is a FeltDB-backed `ExternalCallRecorder` in AppPort.

---

## 7. Distribution and value (no invented numbers)

- **Who could benefit:**
  - Cua developers who build their own harness or application on `@trycua/cua` or the `cua` Python SDK.
  - Users of `cua agent run` with MCP-capable harnesses, for read access today.
  - I have no usage figures for Cua or for these paths, and none are claimed.
- **What is new for them:**
  - Non-computer capabilities with provider-held authority, approvals and outcome semantics. Today these are devices, plus Slack, Stripe, calendars and print, all released at 0.x.
  - Through Home Assistant (0.3.0, unreleased), what Home Assistant connects.
- **Exposure of AppPort:** every AppPort provider becomes reachable from Cua with no per-provider work. That is the distribution effect: one documented path, not one integration per provider.
- **Other frameworks:** nothing here is Cua-specific beyond `connectMcp`. The same host serves Claude Code, Codex, Cursor, the OpenAI Agents SDK and Activepieces' MCP, as any MCP server does.
- **Maintenance:**
  - Small. The example pins published versions, and Cua's MCP client is the official SDK, so protocol upgrades are theirs.
  - The risk is Cua deprecating `connectMcp`, or the `mcpServers` shape. Both are listed in §8.
- **Smallest acceptable upstream contribution:** a documentation guide, or an example under Cua's `examples/` (`CUA-UPSTREAM-PLAN.md`).

---

## 8. Evidence and gaps

**Run here:**

- Install and load of `@trycua/cua` 0.36.8.
- `connectMcp` against the AppPort host.
- The 8 tests and the example (`CUA-INTEGRATION-PROOF.md`).
- `cua agent run --help`.
- Constructing `AgentRunMcpServer` with headers.

**Read, not run:** the agent-run pipeline (`runs.rs`, `acp-runner.mjs`), Spaces approvals, driver internals [AGENT].

**Not verified:**

- A real `cua agent run` with an MCP-capable harness against this host. It needs a model key and a `cua-spacesd` image, and from a sandbox the host must be reachable (`host.docker.internal` or a published address).
- Whether a given harness can send `_meta`. Assumed not.
- The Python SDK path (`cua_sandbox` MCP helpers) against this host. It is expected to work, since it uses the official Python MCP SDK [AGENT], but it was not run.
- Behaviour on Windows and macOS. Linux x64 only here.
