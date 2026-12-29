# Capability-aware and context-aware agent skills: investigation

Status: **investigation only, 2026-12-28.** Nothing was implemented, no upstream repository was modified, and no issue, discussion or PR was opened.

**Inspected:**

| Source | Version / how |
|---|---|
| coreyhaines31/marketingskills | `52e78c7` (2026-12-21), shallow clone |
| agentskills/agentskills | `83021e2` (2026-11-04) |
| anthropics/skills | clone |
| vercel-labs/skills | `cf40f6e` |
| openai/codex | sparse `cfbdbdc` |
| MCP specification | revision 2026-07-28, read online |
| Runtime docs | Claude Code, Codex, Cursor / Grok Build, VS Code, Gemini CLI, OpenCode |
| rkendel1/appport | `b4f2e4a` |
| rkendel1/appport-services | `8d988c7` |
| rkendel1/agent-search (AppPort Search, `@appport/search*`) | `4778b7f` (2026-12-10); all seven packages are 0.1.0 on npm (published 2026-12-10, although its README and STATUS still say "not yet published"); full test suite run here: 368 tests, 366 pass, 0 fail, 2 skipped (they need external services) |
| `@feltdb/core` | 0.29.0 |

**Labels:**

- **[SRC]** read in source.
- **[DOC]** the project's documentation.
- **[ISSUE]** read on GitHub.
- **[INF]** inference.
- **[PROP]** proposed; it does not exist.
- **[UNK]** unknown.

Upstream issue references below are `owner/repo#n`.

---

## 1. Executive summary

**The question:** can skills discover what their environment can do, understand the state relevant to their work, and execute authorized actions, without depending on any provider?

**The answer: mostly yes, with standards that already exist, except for one missing layer.**

**What already exists:**

- **Runtime discovery:** MCP's `tools/list`, which may vary by the caller's authorization, with `inputSchema`, `outputSchema`, and the `readOnlyHint` and `destructiveHint` annotations. Also MCP resources and templates, and host tool search with deferred loading (Claude Code, the Anthropic and OpenAI APIs).
- **Delivery of skills by the provider itself:** MCP's Skills extension (SEP-2640, Final).
- **Approval:** per-host permission and approval models.
- **Context:** marketingskills already has a working, vendor-neutral convention for persistent product context (`.agents/product-marketing.md` with Learnings, `.agents/seo/*`, loop state).

**What is missing:** a vendor-neutral way for a skill to say **what kind of capability it needs, at what access tier, and what context it wants**, so the agent resolves that *at runtime* against whatever is connected.

- **marketingskills** expresses all of this only in prose: tool tables, "ask the user whether Search Console is connected", and a Tier 1 / Tier 2 guardrail document [SRC].
- **The Agent Skills specification** has no requirements field. Every proposal for one is open and stalled, or closed: agentskills#21, #110, #330 → Discussion #392, PR #428, #485, Discussion #195 (by a core maintainer) [ISSUE].
- **MCP** has rejected or shelved every protocol-level grouping and filtering proposal: SEP-1300, 2084, 1821, 2564, 2636. SEP-2487 (`execution.requirements`) is an open draft without a sponsor [ISSUE].
- **MCP's own client best-practices page** says "a skill file can declare which MCP servers it needs", with no mechanism behind it [DOC].

**Recommendation (§16):** contribute a **vendor-neutral "capability needs" convention**. It names needs by *intent and access tier*, never by tool. It is resolved at runtime by the agent from live MCP or other tool metadata, and it degrades gracefully. Prove it first in marketingskills, where the pieces already exist in prose, and carry the evidence to the Agent Skills discussions.

**AppPort and FeltDB:**

- **AppPort is one implementation that can answer such needs precisely**: effect classes, authorization contracts, integration descriptors with `reads`/`writes`, concept IRIs. It owns nothing in the convention.
- **The first AppPort fix is small and concrete:** its MCP projection does not emit the standard `readOnlyHint`/`destructiveHint` annotations that every host relies on (§4).
- **FeltDB is an optional context backend**, not part of the convention.

**AppPort Search (`rkendel1/agent-search`) covers the *catalog* half of the missing layer, not the *runtime* half.** It was missing from the first draft of this report.

- **What it does:** it records AppPort, A2A, MCP and OpenAPI capabilities with provenance and verification. It answers intent queries deterministically, with an explanation of why each result matched. It never calls, connects to or authorizes anything it discovers.
- **What it cannot do:** it cannot see what is connected in a given agent session. It has no intent vocabulary (matching is BM25 keywords), does not treat MCP annotations as effects, and has no MCP interface (§4, §8).

**What AppPort cannot do today:** power the flagship marketing scenarios. It has no Search Console, analytics, CMS, CRM, ads or email providers (§4). Saying otherwise would be marketing, not evidence.

---

## 2. marketingskills: architecture inventory [SRC]

### 2.1 Structure

- **Skills:** `skills/` holds 53 skills. **Every SKILL.md uses exactly three frontmatter fields:** `name`, `description`, `metadata.version` (checked with a grep across all 53).
  - **Budgets:** descriptions are capped at 500 characters, and the pack at 24k (`scripts/check-versions.mjs`), because of Claude Code's skill-listing budget (`AGENTS.md`).
  - **Body template:** "You are an expert…"; `## Reference Routing`; `## Initial Assessment` (starting with the context check); framework sections; `## Output Format`; `## Task-Specific Questions`; `## Tool Integrations`; `## Related Skills`.
  - **Subfolders:** `references/` (almost all skills), `evals/evals.json` (all skills). `scripts/` exists only in ai-seo, cro, conversion-tracking and reverse-engineer-marketing; `assets/` only in ad-creative and conversion-tracking.
- **Tools:** `tools/` holds:
  - `REGISTRY.md`: a Markdown table of about 110 tools (API / MCP / CLI / SDK / Guide).
  - `integrations/`: 153 provider guides.
  - `clis/`: 71 zero-dependency Node CLIs with env-var auth, JSON output and `--dry-run`, plus 170 mocked-fetch contract tests in `tests/clis/`.
  - `SETUP.md`: the guided connection workflow.
  - `PARTNERS.md` + `partners.json`: neutral guides, ◆ Verified Partners (paid, disclosed), and house tools.
  - `composio/` and `aisa/` maps; `aisa/coverage-map.md` is task → skill → data source → limits → alternatives.
- **Context conventions,** all prose, with no loader, schema or validator:
  - `.agents/product-marketing.md` is written by the `product-marketing` skill. It has 15 sections, including **Learnings** (Learning | Evidence | Applies to | Status) and a Changelog. 115 files read it.
  - Multi-brand: `.agents/brands/<slug>/`.
  - SEO memory: `.agents/seo/{brief,claims,queries.csv,queue,snapshots,reports}`.
  - Loop state: `.agents/loops/<loop>.json` + `.log`, with the cursor, handled items, in-flight items and counters (`skills/marketing-loops/references/loop-state.md`).
- **The permission model, in prose:** `skills/marketing-loops/references/loop-guardrails.md`.
  - **Tier 1, autonomous-safe:** read, analyze, draft, stage.
  - **Tier 2, gated:** spend, send, publish, delete, change settings. This needs explicit authorization, caps and an allowlist.
  - It is echoed by `ads` ("draft first… apply only with explicit approval") and by conversion-tracking ("never act on a live site or account the user hasn't named").
- **Distribution:**
  - `npx skills add` (installs only `skills/`, so `tools/` is not present locally; skills therefore link to absolute GitHub URLs, 175 times);
  - `gh skill install`;
  - Claude Code and Codex plugin manifests (`.claude-plugin/`, `.codex-plugin/`, `.agents/plugins/marketplace.json`);
  - ZIPs for Claude web and Perplexity.
  - Cursor and Windsurf have no manifest of their own, and rely on the spec and installers.
- **Quality:**
  - an external validator action, plus skills-ref regression;
  - version checks, a JSON check and a hidden-content scan;
  - a **trigger eval** and a **tool-awareness eval** (`evals/tool-awareness/`, which runs headless Claude Code and measures vendor naming bias).
  - Licence: MIT.
- **Governance:**
  - `CONTRIBUTING.md` sets an integrity rubric: options rather than one answer, one clause per tool, the "swap test", no "best".
  - The guide spec **forbids edits under `skills/` that mention a tool**.
  - There are three PR templates; neutral guide PRs are reviewed in a monthly batch.
- **Upstream activity** [ISSUE]:
  - About 69k stars, 24 open issues and 97 open PRs, with about 40 vendor-guide PRs waiting.
  - **marketingskills#405** led to `SETUP.md`.
  - **#490** ("marketing-workspace: a memory companion", outside author) was closed.
  - The **#83–#157 "MCP infrastructure" lineage** (MCP servers, outcome memory, multi-tenancy) was closed; `mcp/` does not exist on main.
  - **#1013** (open): the registry's MCP column drifts.
  - **#1259** (open PR): a registry consistency checker.
- **The maintainer runs a house tool, Magister** (disclosed, #1004/#1005): a hosted MCP gateway into connected marketing accounts. That is a commercial overlap that any capability contribution must respect.

### 2.2 The questions, answered [SRC]

| Question | Answer |
|---|---|
| Declare required or optional capabilities? | **No**: only prose tables ("Tools Referenced") |
| Discover capabilities dynamically? | **No**: only prose such as "If MCPs/APIs are wired… pull them" (`marketing-plan/references/methodology.md:97`) |
| A common discovery mechanism? | Only `REGISTRY.md`: static, remote, Markdown |
| Local resources referenced? | **Yes**, by the `.agents/*` file conventions, plus `.env.marketing` for credentials |
| Request context? | As questions to ask the user ("Access to Search Console / analytics?") |
| Permissions represented? | **As prose policy** (Tier 1 / Tier 2), not machine-enforced |
| Multiple providers per tool? | **Yes**, deliberately, as prose alternatives; there is no capability id |
| Results persisted? | By convention (`.agents/seo/reports/`, loop logs, approved Learnings) |
| Context shared across skills? | **Yes**: `.agents/product-marketing.md` |
| Adapt to available integrations? | Only through the model's reading of prose |

**Reusable infrastructure:**

- the `.agents/*` conventions;
- the Tier 1 / Tier 2 model;
- SETUP.md's process (environment gate, one tool at a time, secrets in a git-ignored local file, a read-only proof);
- the CLI conventions and contract tests;
- the tool-awareness and trigger evals;
- the coverage-map pattern.

**Documentation or provider-specific:** the 153 guides, the registry tables, the per-skill tool tables, and the per-provider SETUP steps.

---

## 3. The Agent Skills specification and runtimes

### 3.1 The specification (`agentskills/agentskills` `docs/specification.mdx`, https://agentskills.io/specification) [SRC]

- **Frontmatter:**
  - `name` (required);
  - `description` (required);
  - `license`;
  - `compatibility`: free text, 1–500 characters, "environment requirements… Most skills do not need" it;
  - `metadata`: a string→string map "for additional properties not defined by the spec";
  - `allowed-tools`: experimental; it means **pre-approval, not a restriction**.
- **Validation:** the validator (`skills-ref/src/skills_ref/validator.py`, `ALLOWED_FIELDS`) **rejects any other top-level key**. A `requires` or `dependencies` field fails today; `metadata.*` passes.
- **Progressive disclosure:** metadata (about 100 tokens) at startup, the body on activation (under 5,000 tokens recommended), resources on demand.
- **Left to the client:** where skills live, trust, catalog format, activation, enforcement of `allowed-tools`. The client guide never mentions MCP.
- **Governance** (`GOVERNANCE.md`, 2026-11-04; Linux Foundation, Agentic AI Foundation):
  - lead and core maintainers are named;
  - there is a "high bar for additions";
  - proposals go to **GitHub Discussions**, need a sponsor, and need "at least one working implementation";
  - skills-ref takes no code contributions.

**Proposals for requirements** [ISSUE]:

| Proposal | What it asks for | State |
|---|---|---|
| #21 | `mcpServers` | open |
| #110 | skill `requires` | open |
| Discussion #181 | `capabilities: [shell, network…]` | open |
| **Discussion #195** | declarative MCP server dependencies, by core maintainer kurtisvg, citing Codex `openai.yaml` | open, undecided, prompt-cache concerns raised |
| #330 → Discussion #392 | `required-tools` | open; the triager suggests that `compatibility` free text, interpreted by an LLM, is enough |
| PR #428 | MCP requirements RFC | closed: "open a Discussion"; pointer to AI Catalog |
| **#485** | `dependencies.tools.{all,any}` | open, no maintainer reply; commenters raise `server/tool` collisions, "confirmed absence vs incomplete discovery", and "availability ≠ permission" |
| #514 | `metadata` must stay string-valued | open |
| PR #721 | `allowed-tools` is host-specific | open |

**Takeaways** [INF]:

- **A top-level field is unlikely soon.**
- **A namespaced `metadata` convention, plus one working resolver, is the shape that governance asks for.** FactorIn already ships one (`com.factorin.requirements`) [ISSUE, Discussion #195].

### 3.2 Runtimes [DOC, SRC]

| Runtime | Skills | Honours `allowed-tools` | Skills ↔ tools linkage |
|---|---|---|---|
| Claude Code | `~/.claude/skills`, project, plugins | as pre-approval | **Plugins bundle skills + MCP servers + `userConfig` secrets**; **Skills over MCP** (`<server>:<skill>`, v2.1.331+); MCP tools deferred, with tool search |
| Codex | `.agents/skills`, `~/.agents/skills` | not found in core [INF] | **`agents/openai.yaml` `dependencies.tools[] {type: mcp}`**: prompts the user, installs the server, runs OAuth (`codex-rs/core/src/mcp_skill_dependencies.rs`; stable, default on, first-party clients only). `default_tools_approval_mode = writes` prompts on tools not marked read-only. |
| Cursor (docs now on docs.grok.com) | `.agents/`, `.cursor/`, `.claude/`, `.codex/` | [UNK] | none described |
| VS Code Copilot | yes | [UNK] | experimental MCP skills behind a setting |
| Gemini CLI | `.gemini/` or `.agents/skills` | [UNK] | `activate_skill` consent prompt |
| OpenCode | several paths | does not interpret `compatibility` | implements the MCP Skills extension |
| Windsurf, Goose | [UNK] (search snippets only) | [UNK] | [UNK] |

**Takeaway** [INF]: two runtimes link skills to tools today, each in its own way (Codex `openai.yaml`, Claude plugin bundles). Both name **concrete servers**. None resolves an *intent*.

### 3.3 MCP and adjacent standards [DOC, ISSUE]

**MCP 2026-07-28:**

- **The protocol is stateless.** `server/discover` (SEP-2575) replaces the handshake.
- **Tools:**
  - `tools/list` "MAY vary by the authorization on the request".
  - `outputSchema` and `structuredContent`.
  - Annotations: `readOnlyHint`, `destructiveHint`, `idempotentHint`, `openWorldHint`. They are "untrusted unless from trusted servers".
- **Resources and templates:** resources, resource templates, `subscriptions/listen`.
- **Interaction:** elicitation through multi-round-trip requests.
- **Extensions:** Tasks (SEP-2663, Final), Events, and the **Skills extension (SEP-2640)**, which delivers skills with digest-bound approval.
- **Deprecated:** Roots, Sampling and Logging.
- **Rejected or shelved:**
  - grouping and filtering of tools (SEP-1300, 2084, 1821, 2564, 2636);
  - sensitivity annotations (SEP-1913, closed);
  - `execution.requirements` (SEP-2487, open, unsponsored).
- **Server cards (SEP-2127) deliberately omit tools and capabilities,** because they depend on the user and authorization. The registry's `server.json` likewise lists none [DOC].
- **Tool search:** the Anthropic tool-search tool and `defer_loading`, OpenAI's `tool_search`, and Claude Code's deferred MCP tools are all free-text search over descriptions.
- **A2A AgentSkill** (`id`, `tags`, `securityRequirements`) describes what an agent *offers*, not what a skill *needs*.
- **OpenTelemetry GenAI conventions** trace tool calls, with `execute_tool` spans in development; usable for provenance.

**Conclusion** [INF]: **capability truth is live and checked against authorization.** A skill-side convention must resolve at runtime against live listings, never against static catalogs.

---

## 4. AppPort capability inventory, from the skill's side

All of AppPort is TypeScript; nothing in it is specific to any agent host [SRC].

| Capability | Package / source | API | Protocol | Tests | Status | Skill relevance | Gap |
|---|---|---|---|---|---|---|---|
| Manifest: capabilities with input/output schemas, `effect` (`observation`/`consequential`), `authorizationContract`, idempotency | `@appport/core` `registry.ts`, `@appport/protocol` `manifest.ts` | `GET /.well-known/appport`, manifest | HTTP, WS, in-process | manifest 25, discovery 5 | Released (1.17.0 / 1.9.1) | Answers "what can this application do, and is it read-only?" precisely | — |
| Integration descriptor: `purpose`, `effects[]`, `access` (`reads`/`writes` resources), `approval`, `preconditions`, `failures`, `coverage` | `@appport/protocol` `integration.ts`; spec §15.2 | `manifest.attributes["appport.integration/1"]` | (manifest) | integration 3, lint 13, publication 10 | Released | **The closest existing model of intent**: what a capability reads and changes, and whether it needs approval | No shared vocabulary of resource or intent names |
| Finding capabilities by declared meaning | `@appport/integration` `findCapabilities` (`select.ts:44`), `planIntegration` | selector by capability, `reads`, `writes`, effects | library | plan 15, graph 33 | Released | Resolves "something that reads X" across manifests | Library, not an agent-facing tool |
| Semantic field annotations | `x-appport-concept`, `x-appport-unit` (spec §15.3) | JSON Schema keywords | — | protocol | Released | Fields carry concept IRIs | No marketing vocabulary |
| MCP projection | `@appport/mcp` 1.5.7 | `createMcpHandler` | MCP streamable HTTP | 65 | Released | Any host can list and call the capabilities | **Emits no standard MCP `annotations`**: the effect lives only in AppPort's own `_meta` (`mcp/src/server.ts:92–99`). Hosts (Codex `writes` mode, ChatGPT confirmations, Claude Code parallel reads) cannot see what is read-only. **A small fix, and the first one to make.** |
| Approvals enforced at invocation | `@appport/core` `enforceApprovals`, `@appport/authorization` | `approvalRef` in `_meta` | MCP / HTTP | spec tests; `integrations/cua` 8 | Released, opt-in | Consequential acts refused until approved | Harnesses cannot set `_meta` (observed in the Cua work) |
| Outcome classification (rejected / failed / unknown) and reconciliation | `@appport/protocol` `invocation.ts`; `@appport/core` `reconciliation.ts` | tool error `_meta`, `appport.invocation.status@1` | MCP / HTTP | 7 + actions | Released | "Did it happen?" verification after acting | Only AppPort's own `_meta` keys |
| Resources contract (physical): list, get, state, events | `@appport/physical` (`spec/resources-1.md`) | `physical.resources.*` | MCP / HTTP | 81 | 0.2.1 released; Home Assistant adapter unreleased | Read-only state of devices and spaces | Physical things only |
| Events and resumable event log | `@appport/core` `event-log.ts`; `@appport/mcp-bridge` `EventResourceHub` | `appport.events.read@1`, MCP resources | MCP / HTTP | 18 | Released; memory only | Changes since last time | No durable log |
| Providers | `appport-services/providers/*` | Slack, Stripe, Google and Microsoft calendars, iMessage, Prodigi, physical | MCP / HTTP via host | 14–81 each | 0.x released | **Stripe** → pricing (`billing.read`); **Slack** → community and social; **calendars** → events | **No Search Console, GA4, CMS, CRM, ads or email-marketing providers**, which is most of marketing |
| **Capability catalog and intent discovery (AppPort Search)** | `rkendel1/agent-search`: `@appport/search-core` (a FeltDB-backed resource ledger), `-index` (BM25 projection, `SearchApi.discover`, `capability`), `-ingest` (adapters for AppPort, A2A, MCP Registry, publisher-submitted `tools/list`, OpenAPI), `@appport/search` (service, CLI, `SearchClient`) | REST `POST /v1/discover`, `GET /v1/capabilities/:id?asOf=`; AppPort `search.discover`, `search.capability`, … at `/.well-known/appport`; TS `SearchClient` | HTTP, AppPort. **No MCP server** [SRC] | 368 run here: 366 pass, 2 skipped | 0.1.0 published; the libraries are labelled experimental | **Answers "what exists that can do X, what it states it needs (inputs, permissions, auth, effect), and how much to trust that"**, deterministically and with match explanations and point-in-time history. Discovery is never authorization: by design it never invokes anything | **Catalog, not runtime:** it does not know what a session has connected. **No intent vocabulary**, so keyword matching misses synonyms ("bill" ≠ "invoice"); "search" is a stopword; "data" becomes a dataset type filter and can zero out results (seen in the agent's probe run). **MCP `readOnlyHint`/`destructiveHint` are recorded and shown as publisher hints, but not mapped to `effect`**, so effect filters cover AppPort only. MCP tools enter only when a publisher submits a `tools/list`; MCP is "unverifiable". There is no agent-facing MCP or plugin transport, and someone must run an installation and ingest into it |
| Computer interaction, browser | — | — | — | — | **Missing** (AppPort Search has an isolated browser, but only for reading pages) | — | Cua and the hosts do this |
| Credentials | `@appport/core` provider connections (`apiKey`, `oauth2`); Services custody interfaces | `connection.fetch` | — | credential-custody 13 | Released (interfaces); no production custody backend ships | Credentials never visible to the model | Needs a host |

**What a skill can safely discover:** the manifest is public by design (spec §16.1), and so is the MCP tool list in AppPort's host (observed: listing works without a token; calls do not). **Calling** always needs an authorized principal, and consequential calls can require an approval. Discovery is therefore never authorization, which is exactly the rule a capability-aware skill needs.

---

## 5. FeltDB as persistent context [SRC]

**What it offers:**

- **Collections** with state contracts, bounded queries (filters, `limit` ≤ 1,000), references, optimistic concurrency, atomic transactions, and history and provenance routes on the server.
- **Experimental agent-memory types** (`dist/agent-memory.d.ts`): `AgentMemoryEntry { key, value, type: fact | observation | decision | outcome | goal | plan, createdAt, expiresAt, valid }`, stored under `flow://agent/{name}/memory/*`.
- These map closely onto marketingskills' Learnings (evidence, applies-to, status) and decisions.

**What it lacks:**

- **No agent-facing surface:** there is no MCP server in the package. The JS API needs Node ≥ 24 or a browser; otherwise it is the Rust HTTP server, which is not distributed as a binary.
- **Maturity:** pre-1.0, with a single maintainer. Agents and workflows are marked experimental.
- **AppPort route not released:** AppPort's `@appport/feltdb` (the durable-state contract: `state.read`, `state.query`, `state.commit`) is unreleased.

**For skills:**

- **Today the right context store is the files marketingskills already uses.** They are portable, reviewable, in git, and need no server.
- **FeltDB becomes useful when context outgrows files:** many brands, many audits, queries such as "outstanding recommendations for site X", and concurrent agents.
- **The convention must name the *context* (prior audits, approved changes, open recommendations), not the store.** Files, FeltDB, a CRM or a notes app can each answer it.

---

## 6. Existing ecosystem integration (Level 1)

**What "integrating AppPort" means in marketingskills today:** a neutral guide in `tools/integrations/appport.md` following `PARTNERS.md`'s spec, plus a registry row. It would be reviewed in the monthly batch, with about 40 such PRs already waiting.

**Value: low.**

- AppPort has no marketing providers.
- A guide for a capability layer with nothing marketing-specific to connect fails the "swap test" in spirit.
- The repository's history shows outside "infrastructure" (MCP servers, memory) not being absorbed (#83–#157, #490).

**Not recommended as the first step** [INF].

---

## 7. Five end-to-end scenarios (with real skills)

Each scenario has three parts:

- **Today:** what the skill does now [SRC].
- **Capability-aware:** what changes under the proposed convention [PROP].
- **Can be implemented with:** what exists today versus what would have to be built.

### 7.1 seo-audit (v2.3.1)

**Today:**

1. It reads `.agents/product-marketing.md`.
2. It asks about site type, goals, keywords, traffic, migrations and scope, and "Access to Search Console / analytics?".
3. It then runs a prioritised audit.
4. It warns that `web_fetch` misses JS-injected schema.
5. The user supplies exports.

**Capability-aware:**

- **The skill declares its needs:** `site.read`, `search-performance.read`, `analytics.read` optional, `cms.draft` optional (Tier 1), `cms.publish` (Tier 2). It also names the context it wants: prior audits, approved changes, known constraints, open recommendations.
- **The agent resolves the needs** against live tools:
  - read-only tools whose descriptions or output schemas match search performance (any Search Console MCP, CLI or API);
  - a browser or crawler for `site.read`;
  - files for context.
- **It then:**
  - says what it found;
  - says what is missing, with its effect on the audit ("no search data: indexing findings are inferred from crawl only");
  - audits with real data;
  - drafts changes;
  - asks approval before publishing;
  - verifies by re-reading;
  - appends the report and Learnings.

**Can be implemented with:** files, MCP tools, annotations and host approval. **Missing:** the convention and its vocabulary.

### 7.2 analytics (v2.3.2)

**Today:** questions about the business and stack, then a tracking plan; it cannot inspect live properties.

**Capability-aware:**

- **Needs:** `analytics.read` (events, conversions), `tag-manager.read`, optionally `analytics.configure` (Tier 2).
- **The agent:**
  - lists existing events through any read-only analytics tool;
  - diffs them against the plan;
  - proposes changes;
  - does not touch the configuration without approval (Tier 2, matching conversion-tracking's "never act on a live site the user hasn't named").

### 7.3 cro

**Today:** page, goal and traffic questions; recommendations; no data pulled.

**Capability-aware:**

- **Needs:** `site.read`, `analytics.read` (funnel), `experiments.read`, and context (previous tests, Learnings).
- **The agent:**
  - reads funnel drop-off and past experiment results where reachable;
  - excludes ideas already tested (from Learnings);
  - marks every recommendation with its evidence or "assumption".

### 7.4 customer-research

**Today:** three modes; the user uploads transcripts and tickets; it names public sources (Reddit, G2, HN). The registry lists support and survey tools that no skill connects to.

**Capability-aware:**

- **Needs:** `support.read`, `surveys.read`, `reviews.read`, `calls.read` (all Tier 1), and context (personas, prior research).
- **The agent:**
  - queries only what is reachable and authorized;
  - quotes with provenance (source, id, date);
  - stores themes as Learnings with evidence.

### 7.5 pricing

**Today:** it asks for prices, ARPU, churn and conversion; it never suggests reading billing data, though `methodology.md` mentions a Stripe MCP.

**Capability-aware:**

- **Needs:** `billing.read` (plans, prices, subscription counts, churn), and context (positioning, past price changes).
- **AppPort can power this today:** `@appport/stripe` 0.1.1 offers customers, payment intents, subscriptions and events, through `@appport/mcp`. It declares 12 `observation` and 7 `consequential` capabilities in source (`providers/stripe/src`), but **its MCP tools would not show as read-only until the annotations gap (§4) is fixed**.

### 7.6 Example interaction (seo-audit, the full sequence)

```
User: Audit our website's organic search performance.
Agent:
 1. Loads seo-audit. Reads its declared needs [PROP]: site.read, search-performance.read; optional analytics.read;
    tier 2 for cms.publish; context: prior-audits, approved-changes, open-recommendations.
 2. Reads .agents/product-marketing.md and .agents/seo/reports/ (exists today).
 3. Discovers tools: tool search or tools/list [exists], filtered by readOnlyHint for the Tier 1 needs [exists in MCP].
 4. Matches "search performance": a Search Console tool is connected, read-only. There is no analytics tool.
 5. Calls it with its inputSchema; uses structuredContent [exists].
 6. Says: "Analytics is not connected; conversion impact is estimated, not measured."
 7. Finds the open recommendations from the last audit (file) and checks which were done (re-crawl).
 8. Produces findings, each with evidence (tool + query + date) and confidence.
 9. Offers to apply title fixes: a Tier 2 publish. Asks for approval; the host's approval UI fires [exists, host-specific].
10. Applies. Re-reads the page to verify. Records it in the report and Learnings (file today; FeltDB optional).
```

**Today:**

- Steps 2–3, 5, 9 (approval) and 10 (as files) exist.
- Step 4 works by the model's judgement over descriptions.

**Missing:** step 1's declaration, the shared intent vocabulary, and a deterministic "not available" report.

---

## 8. Opportunities (16)

**Scoring:** 1–5 each for user value, adoption breadth, architectural leverage, vendor neutrality, feasibility, upstream likelihood and maintenance (5 means low cost).

- **Independent total** (out of 35) **ranks** the opportunities.
- **AppPort and FeltDB relevance** is shown separately, and does not raise a rank.

| # | Opportunity | Target | Existing → proposed | Layer | Indep. /35 | AppPort | FeltDB |
|---|---|---|---|---|---|---|---|
| S1 | **Capability-needs convention**: intents + access tier + context needs, in `metadata` (string-valued) and/or a referenced file, resolved at runtime and degrading gracefully | Companion spec, piloted in marketingskills, evidence to agentskills Discussions #195/#392/#485 | prose tables → machine-readable needs | Convention | **30** | 3 | 1 |
| S2 | **A shared capability vocabulary for marketing**, derived from the registry categories and `aisa/coverage-map.md` (task → intent → tier) | marketingskills `tools/` | Markdown categories → intent ids | Repo | **28** | 2 | 0 |
| S3 | **SETUP.md reports capabilities, not just tools** ("search-performance.read: connected, read-only") | marketingskills `tools/SETUP.md` | per-tool status → per-intent status | Repo | **27** | 1 | 0 |
| S4 | **"Unavailable is not failing"**: a standard way for skills to say what they could not access and how that limits conclusions (generalises ads' "label unavailable inputs MISSING") | marketingskills shared reference | per-skill prose → one shared rule | Repo | 27 | 1 | 0 |
| S5 | **Tier mapping onto standard annotations**: Tier 1 = `readOnlyHint: true`; Tier 2 = `destructiveHint` or not read-only, so needs approval; host approval honoured | Convention plus `loop-guardrails.md` | prose tiers → hint-based rule | Convention | 27 | 3 | 0 |
| S6 | **AppPort MCP projection emits standard annotations** from `effect` and idempotency | `appport/packages/mcp`, `mcp-bridge` | `_meta` only → `annotations` | AppPort | 26 | 5 | 0 |
| S7 | **Context needs by name** ("prior audits", "open recommendations"), resolved from `.agents/` files by default and from any store optionally | Convention plus marketingskills `.agents/` docs | ad-hoc paths → named context slots | Convention | 26 | 1 | 3 |
| S8 | **Provenance note on outputs** (which tool or context, when) using what the host already traces (OTel GenAI `execute_tool` spans) | Convention | none → required "Evidence" lines | Convention | 25 | 2 | 2 |
| S9 | Eval: capability-aware behaviour with and without a connected tool (extend `evals/tool-awareness`) | marketingskills `evals/` | bias eval → availability eval | Repo tests | 25 | 0 | 0 |
| S10 | Reference resolver: a small, host-neutral script that reads a skill's needs and reports matches from the session's own `tools/list` (runtime), optionally enriched by a catalog query | Companion repository | none → reference implementation | Tooling | 24 | 3 | 0 |
| S17 | **AppPort Search as the catalog side of resolution.** (a) Map MCP annotations, OpenAPI methods and A2A onto one hint-labelled read/mutate effect, so `effects` filters work across protocols; (b) accept intent ids from S2 as a structured filter and exact-name lookup; (c) expose `discover` and `capability` over MCP. An agent then intersects its session inventory with the catalog. | `rkendel1/agent-search` | AppPort-only effect, keyword matching, no MCP → cross-protocol effect, intent ids, MCP transport | AppPort Search | 21 | 5 | 2 |
| S11 | Codex `openai.yaml` / Claude plugin parity note: how needs map onto each runtime's concrete dependency mechanism | Convention docs | fragmented → documented mapping | Docs | 23 | 0 | 0 |
| S12 | Pricing skill reads billing data where reachable (`billing.read`) | marketingskills `skills/pricing` | asks the user → reads | Skill | 22 | 3 (Stripe) | 0 |
| S13 | Durable context store for many brands and audits, behind S7's named slots | AppPort `@appport/feltdb` (release it) or an MCP server over FeltDB | none → optional backend | AppPort / FeltDB | 20 | 3 | 5 |
| S14 | AppPort providers for marketing systems (Search Console, GA4, a CMS) | appport-services | missing → providers | AppPort | 19 | 5 | 0 |
| S15 | Skills over MCP for account-specific context (Claude Code's advice: serve a skill from the server when it "depends on the user's account") | AppPort host or providers | none → server-delivered skills | AppPort | 18 | 4 | 1 |
| S16 | Upstream requirements field in the Agent Skills spec | agentskills | none → field | Spec | 17 | 1 | 0 |

**On the lower ranks:**

- **S16 is last** because governance asks for implementations and Discussions first, and a top-level key fails the validator.
- **S14 and S15 rank low independently.** They help AppPort, not the ecosystem's convention.

**Detail for the top five:**

- **S1.**
  - **Exact files:** a new companion document, plus in marketingskills a shared reference and one pilot skill.
  - **Security:** needs grant nothing; discovery is never permission (#485's point).
  - **Maintenance:** low. Text, resolved by the model and optionally by a script.
  - **Tests:** S9's eval.
- **S2.** A vocabulary of about 25 intents (e.g. `site.read`, `search-performance.read`, `analytics.read`, `analytics.configure`, `cms.draft`, `cms.publish`, `crm.read`, `crm.write`, `ads.read`, `ads.change`, `email.send`, `billing.read`, `support.read`, `reviews.read`).
  - Each has a tier and a generic detection hint, and **names no tools**, so it passes the swap test.
  - Built from `REGISTRY.md` "By Category" and `coverage-map.md`.
- **S3.** SETUP.md's step 6 ("report connected / waiting / failed") gains a per-intent line. No code.
- **S4.** One shared reference, plus a single line in each skill's Initial Assessment. Body only, so the description budget is untouched.
- **S5.** One table: tier ↔ MCP annotations ↔ host approval (Codex `writes` mode, Claude Code permissions, ChatGPT confirmations). It states that annotations from untrusted servers are hints, never permission.

---

## 9. Architecture alternatives

| Option | Works without AppPort / FeltDB | Vendor-neutral | Multi-agent | Dynamic | Respects permissions | Context cost | Verdict |
|---|---|---|---|---|---|---|---|
| A. Instructions in each skill | yes | if written carefully | yes | by model judgement | by prose | low | Today's state; inconsistent across 53 skills |
| B. Shared skill convention | yes | yes | yes | yes, resolved at runtime | yes, through host approval | low (body only) | **Core of the recommendation** |
| C. Spec extension | yes | yes | needs runtimes | yes | yes | metadata in catalog | Not first: governance wants Discussions and implementations; the validator rejects new keys |
| D. Runtime-based discovery | yes | yes | differs per runtime | yes | yes | low (tool search) | **Already exists** (tool search, `tools/list` by authorization); B relies on it |
| E. AppPort-native discovery | **no** | no | via MCP | yes | yes | — | Rejected: would make the convention AppPort's |
| F. Hybrid: B + D, with AppPort as one implementation | yes | yes | yes | yes | yes | low | **Recommended** |
| G. Catalog-first (a search service such as AppPort Search decides what to use) | no (needs a running installation) | yes, if its vocabulary is neutral | via REST, AppPort, or MCP if added | **no**: a catalog does not know what is connected | yes (never authorizes) | low per query | **A complement to F, not a replacement.** It is useful for "what could I connect?" and for trust evidence, but the runtime inventory stays authoritative for "what can I use now" |

---

## 10. Proposed capability and resource discovery model [PROP, unless marked]

1. **Declare** (in the skill, inert text the validator accepts):
   - `metadata.capabilities`: `"search-performance.read site.read"`
   - `metadata.capabilities-optional`: `"analytics.read cms.draft"`
   - `metadata.context`: `"prior-audits approved-changes open-recommendations"`
   - These are string values, per agentskills#514.
   - Plus a body line: "Before starting, resolve these needs (see the shared capability reference); report what is unavailable."
2. **Resolve:**
   - **Tools:** the agent uses what the host already provides: tool search, or `tools/list` [exists]. It matches by description and `outputSchema`, prefers `readOnlyHint: true` for read intents [exists], and checks for local CLIs (marketingskills' `tools/clis/*` with `.env.marketing`) [exists].
   - **Optional catalog:** for a need nothing in the session serves, the agent may query a catalog such as AppPort Search (`search.discover`) for "what could be connected", with its trust evidence [exists, but REST/AppPort only and keyword-matched]. A catalog result is a *suggestion to connect*, never a usable tool, until it appears in the session's own listing.
   - **Context:** the agent reads `.agents/` files [exists], and optionally any context tool or resource it finds [exists in MCP: resources and templates].
3. **Report.** The agent prints the resolution: each intent with what serves it, read-only or not, or "unavailable". This makes "confirmed absence vs incomplete discovery" (#485) explicit: "not found among the tools listed" is not "does not exist".
4. **Read.** Tier 1 calls go through the host's normal permission flow.
5. **Act.** A Tier 2 intent always asks first, through the host's approval [exists, host-specific]. Never infer permission from discovery or from an annotation.
6. **Verify.** Re-read with a read capability after acting. Where the provider offers reconciliation (AppPort's `appport.invocation.status`) [exists in AppPort], use it.
7. **Record.** Append evidence and Learnings to the context, as files by default [exists], with provenance lines (tool, query, time).

**What would be built** (none of it exists):

- the companion convention document;
- the intent vocabulary;
- the S9 evals;
- optionally the S10 resolver;
- on AppPort's side, S6.

---

## 11. Security and permission model

| Rule | Basis |
|---|---|
| Discovery is never authorization | MCP `tools/list` may already be filtered by authorization; agentskills#485 commenters |
| Annotations are hints, not permission | MCP 2026-07-28: "untrusted unless from trusted servers" |
| Tier 2 (spend, send, publish, delete, settings) always needs explicit approval, caps and an allowlist | marketingskills `loop-guardrails.md` [SRC] |
| Never act on an account the user has not named | marketingskills conversion-tracking non-negotiable #7 [SRC] |
| Secrets never enter chat or skills | marketingskills SETUP.md (`.env.marketing`, umask 077); AppPort `connection.fetch` [SRC] |
| A provider can enforce approval itself | AppPort `enforceApprovals` [SRC]; skills must still ask, because harnesses cannot pass approval references |
| Context may contain customer data: least read | Resolve named context slots, never "load everything" |

---

## 12. Cross-agent compatibility

| Element | Claude Code | Codex | Cursor / others |
|---|---|---|---|
| Skill text and `metadata` | yes (`metadata` ignored by MCP-served skills) | yes | yes |
| Tool discovery | deferred MCP and tool search | MCP `enabled_tools`; `writes` approval mode | MCP tools [UNK on search] |
| Read-only detection | `readOnlyHint` | `readOnlyHint` (approval mode) | [UNK] |
| Approval for Tier 2 | permission prompts | approval modes | host prompts [UNK detail] |
| Context files | yes | yes | yes |

**What has been tested:**

- **Not tested in any runtime:** the convention itself, which does not exist yet. That is the first thing to test (§15).
- **Constraint for the convention:** it must not rely on Claude-specific `!` injection (marketingskills' own rule) or on Codex's `openai.yaml`.

---

## 13. Distribution and adoption

- **Skills are found through:** skills.sh and `npx skills` (79 agents), `gh skill`, plugin marketplaces, and GitHub. **None handles tool requirements** (vercel-labs/skills: no requirements code [SRC]); only Codex `openai.yaml` and Claude plugin bundles carry them, and only concretely.
- **The future the brief describes** (skills advertise needs, applications advertise abilities, the agent finds the intersection, the user authorizes, results are kept) needs exactly three things:
  1. a needs convention (S1);
  2. providers that describe abilities truthfully, through MCP annotations and output schemas (S6 for AppPort);
  3. hosts' existing tool search and approval.

**AppPort's real distribution path** is to be the provider whose capabilities resolve best:

- correct annotations;
- effect and approval semantics;
- outcomes that can be verified.

**It is not** a branded skill pack, and not "AppPort" written into skills. Distribution follows when AppPort has providers people need (S14). Today, for marketing, that is only Stripe and Slack. **Without marketing providers there is no distribution in this repository, whatever the convention.**

---

## 14. Ranked contributions

1. **S1 + S2 + S4 + S5,** as one coherent contribution to marketingskills: a shared vendor-neutral capability reference, piloted in two skills, with an eval (S9).
2. **S6** in AppPort: standard MCP annotations (independent, about 1 day).
3. **S17** in AppPort Search: a cross-protocol effect filter built from MCP annotations, intent ids as structured filters, and an MCP transport for `discover` and `capability`.
4. **S3**: SETUP.md capability reporting.
5. Carry the pilot's evidence to agentskills Discussion #195 / #485, as a `metadata` companion convention with one working resolver (S10).
6. **S13 / S14**, AppPort-side, if the convention takes.

---

## 15. Recommended first upstream contribution and test plan

**First, open a marketingskills issue** (not a PR) proposing:

- `tools/CAPABILITIES.md` [PROP]: about 25 intents, each with a tier (from `loop-guardrails.md`), a generic detection hint, and the coverage-map's limits and alternatives. **It names no vendor.**
- A shared reference `skills/<shared or product-marketing>/references/capability-check.md` [PROP]: resolve, report unavailable, never infer permission.
- A pilot in **seo-audit** and **pricing**: one Initial Assessment line plus `metadata.capabilities`. Body and metadata only, so the description budget is unchanged.

It must pass the repository's own gates:

- **validators** (skills-ref accepts `metadata.*`);
- **the tool-awareness eval** (no vendor named more often);
- **the swap test**;
- **cross-agent** (no `!`).

**Tests:**

- **A new eval case per pilot skill,** run in three conditions:
  - no tools: the agent says what it lacks and asks;
  - a read-only search-performance tool present: it uses it and cites it;
  - only a mutating tool present: it does not publish without approval.
- **Run in at least Claude Code (headless, as the repository's evals do) and Codex,** which is what proves the convention is not Claude-specific.

**Why maintainers might accept it:**

- It turns their existing prose (tiers, "if wired, pull", coverage map) into one shared, testable rule.
- It reduces per-skill tool tables.
- It names no vendor, the house tool included.
- It ships with evals in the form they already run.

**Why they might not:**

- They may prefer `compatibility` free text.
- Magister is a commercial overlap.
- Outside infrastructure proposals have been closed before (#490, #83–#157).

That is why the step is an issue first, not a PR.

---

## 16. Recommendation

1. **The strongest opportunity:** a vendor-neutral **capability-needs convention**. Skills declare needs by intent and tier, and say what context they want. The agent resolves these at runtime with existing discovery and approval, and reports what is unavailable.
2. **Why there:**
   - marketingskills already has every ingredient in prose (tiers, coverage map, shared context, SETUP), plus the evals to prove behaviour.
   - The Agent Skills spec's governance asks for exactly this: a Discussion backed by a working implementation.
3. **What it is:** a convention plus a repository contribution, with an optional reference resolver. It is not an integration and not a core feature.
4. **AppPort functionality that can power it now:**
   - **AppPort Search** for the catalog side ("what exists that could serve this need, and how trustworthy is it"), deterministic, with match explanations; S17 makes it fit for this;
   - manifests with `effect` and authorization;
   - integration descriptors (`reads`/`writes`, approval);
   - `findCapabilities`;
   - `@appport/mcp`;
   - `@appport/stripe` for pricing.

   The annotation fix (S6) comes first.
5. **What FeltDB can contribute:** optionally, the durable store behind named context slots (agent-memory entry types, history, provenance), through `@appport/feltdb` once released, or through an MCP server. **It is not part of the convention.**
6. **What must be built:**
   - the convention document and intent vocabulary;
   - the pilot edits and evals;
   - optionally the resolver;
   - AppPort S6;
   - later, AppPort marketing providers (S14).
7. **How it works without Boundry:** entirely. Files, any MCP server, host tool search and host approval.
8. **The smallest credible upstream contribution:** an issue in marketingskills proposing `tools/CAPABILITIES.md`, plus a two-skill pilot with evals, offered as a PR after the maintainer agrees.
9. **What would make maintainers accept it:** neutrality that their own tool-awareness eval measures, less duplicated prose, and eval evidence in two agents.
10. **How it could become a distribution channel for AppPort:** when skills ask for intents, the providers that describe themselves most truthfully get used. AppPort Search is the natural place where an unmet need ("nothing connected serves `billing.read`") becomes a suggestion of what to connect, provided its vocabulary stays vendor-neutral and it ranks non-AppPort capabilities on the same terms. AppPort must fix S6 and offer providers marketers need (S14). There is no shortcut through the skills themselves.
11. **The next venue if it succeeds:** agentskills Discussion #195 / #485, proposing the `metadata` companion convention with the pilot as its working implementation. Then MCP SEP-2487's working group, on the tool side of the same intent vocabulary.

**The central question.** Yes: skills can learn what their environment can do, read the relevant state and act with authorization, with nothing provider-specific, using MCP discovery, annotations, host approval and file context that already exist. What is missing is the small layer that lets a skill *say what it needs in terms any provider can satisfy*. That layer is the contribution.

---

## 17. What we did not think to investigate

1. **AppPort's MCP projection hides read-only-ness from every host** (§4). It is the gap that would have undermined AppPort in any capability-aware world, and it is a one-day fix.
2. **Server cards and the MCP registry deliberately carry no capabilities.** Capability truth is per user and per authorization, so any static catalog or "skill marketplace that knows what tools you have" runs against the protocol maintainers' stated rationale.
3. **marketingskills already measures vendor bias with an eval.** Any capability wording will be judged by numbers, not by argument. That is a gift: the convention can be evaluated the same way.
4. **`npx skills` installs only `skills/`,** so every reference to `tools/` is a remote GitHub link today. A capability reference that a skill depends on must live inside the installed skill, or be duplicated.
5. **MCP-served skills ignore `metadata`** in Claude Code. A convention in `metadata` must also be stated in the body, to survive delivery over MCP.
6. **The repository's maintainer runs a hosted gateway into marketing accounts** (Magister). Any capability layer competes with a house tool. Neutrality is therefore not just ethics but a condition of acceptance.
7. **AppPort already has a capability search service,** `rkendel1/agent-search`, which the first draft missed because it lives outside both AppPort repositories. Its own design rule ("discovery is not authorization, and authorization is not execution") is the rule this convention needs. Its keyword tables show why an intent vocabulary matters: dotted intent ids and words like "search" and "data" are mangled today.
8. **"Confirmed absence vs incomplete discovery"** (#485) is the subtle failure: tool search over descriptions can miss a tool that exists. The report step must say "not found", never "not connected".

## Sources

- **marketingskills:** paths cited inline.
- **Agent Skills:** https://agentskills.io/specification, agentskills/agentskills (`docs/specification.mdx`, `skills-ref/src/skills_ref/validator.py`, `GOVERNANCE.md`, `CONTRIBUTING.md`), issues and discussions as cited.
- **MCP:** https://modelcontextprotocol.io/specification/2026-07-28 (tools, changelog), https://modelcontextprotocol.io/extensions/skills/overview, https://modelcontextprotocol.io/docs/develop/clients/client-best-practices.
- **Runtimes:** https://code.claude.com/docs/en/skills and /mcp; https://learn.chatgpt.com/docs/build-skills; https://docs.grok.com/build/agents-window/skills; https://code.visualstudio.com/docs/copilot/customization/agent-skills; https://geminicli.com/docs/cli/skills/; https://opencode.ai/docs/skills/.
- **Codex:** `codex-rs/core/src/mcp_skill_dependencies.rs`.
- **AppPort:** `packages/mcp/src/server.ts`, `packages/integration/src/select.ts`, `packages/protocol/src/integration.ts`.
- **FeltDB:** `dist/agent-memory.d.ts` in `@feltdb/core` 0.29.0.
