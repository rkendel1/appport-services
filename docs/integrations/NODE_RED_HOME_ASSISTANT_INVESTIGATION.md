# AppPort agent access for Node-RED and Home Assistant: investigation

Status: **research and architecture proposal; nothing implemented.** December 2026.

> **Update:** `HOME_ASSISTANT_ADAPTER_PLAN.md` §1 resolves this document's open gaps. Corrections:
>
> - Assist exposure **is** readable by a non-admin, through `options.conversation.should_expose` in `config/entity_registry/list`, but only for entities Home Assistant has already evaluated. Labels remain the recommended selector.
> - Native MCP release history: `mcp_server` arrived in 2025.2, Streamable HTTP in 2025.11, `require_admin` in 2026.10, `read_only` and the admin `homeassistant` API in 2026.11. There are still no subscriptions as of 2026.12.4.

What was inspected:

| Source | Version | How |
|---|---|---|
| rkendel1/appport | `7e75700` (core/sdk 1.17.0) | Source read |
| rkendel1/appport-services | `2841a72` | Source read |
| node-red/node-red | `3d7a7c4`, release 5.0.12 (2026-12-18) | Shallow clone, source read |
| home-assistant/core | `dev` `05862a31f2f9`, `const.py` = 2027.1.0.dev0 | Sparse clone, source read |
| Community packages | as of 2026-12-28 | npm registry metadata, git HEAD dates, READMEs |

Labels used in this document:

- **[SRC]**: read in source.
- **[META]**: registry or git metadata.
- **[README]**: the project's own claim, not verified.
- **[INFERENCE]**: my reasoning, not tested.

---

## A. Executive conclusion

There is a real opportunity, but it is narrower than "make both platforms agent-accessible", and it is not one `@appport/iot` package.

### Home Assistant

Agent discovery and operation **already exist natively**.

- HA core ships an MCP server, `components/mcp_server` [SRC]:
  - OAuth discovery, plus tools built from HA's LLM API layer.
  - Non-admin agents operate entities that are exposed to Assist.
  - Admin agents can search and call any action.
- The community leader is `homeassistant-ai/ha-mcp` [META]. It is an admin-oriented wrapper.
- Another HA MCP server would be duplication.

AppPort's genuine increment for HA is four things that neither the native server nor any community server provides:

1. **Events to agents.** HA's MCP server has no subscriptions or notifications of any kind [SRC: nothing in `mcp_server/*.py`]. AppPort has events, a resumable event log (`appport.events.read@1`, spec §11.3), and an MCP projection of events as subscribable resources (spec §18.6, `@appport/mcp-bridge`).
2. **Authority per capability and per resource, with effect classes.**
   - HA's boundary is effectively admin vs non-admin. A normal user holds `{entities: True}` (`auth/permissions/system_policies.py`) [SRC], and Assist exposure is one shared list.
   - `appport.resources/1` separates read, advisory and actuation into separately grantable capabilities.
   - Actuation is refused for agent principals unless the operator opts in (`spec/resources-1.md` §4).
3. **Honest outcomes.** Idempotency keys, deterministic invocation ids, and `EFFECT_OUTCOME_UNKNOWN` instead of a silent retry (`spec/resources-1.md` §5).
4. **Portability.** The same `physical.*` contract already serves MQTT and HTTP devices through `@appport/physical`. An agent or application written against it works unchanged over HA, which bridges thousands of device integrations.

### Node-RED

There is no upstream agent support [SRC: no MCP/LLM code in core].

- Existing community packages are of two kinds:
  - **Admin-API wrappers.** These give agents full flow-edit and deploy power, which is effectively remote code execution.
  - **Opt-in "flow as tool" nodes.** The user must add new nodes and a schema per flow.
- **Automatic** exposure of existing flows is not achievable at useful quality. Flows have no input or output schemas, and the safe set of callable flows cannot be inferred (§2B).
- An AppPort contribution would still require an opt-in annotation per flow. Its advantage over `@frtnbach/node-red-contrib-mcp-server` is real but modest:
  - no new nodes in flows;
  - AppPort's authorization, outcome and event contract.

### Decision standard

> Can we make existing Node-RED and Home Assistant installations automatically discoverable and operable by authorized agents
> through AppPort, with less integration work and better capability portability than the existing alternatives?

- **Home Assistant: yes, for the parts that matter.**
  - Discovery from HA's registries is automatic.
  - Registration stays an explicit operator decision, which `@appport/physical` already requires.
  - Events, per-capability authority and portability are better than the alternatives.
  - It is not better at basic "turn on the kitchen light from Claude", because HA already does that.
- **Node-RED: not automatically.** Opt-in exposure is possible but only marginally better than what exists. A stronger Node-RED contribution is the other direction: Node-RED flows *consuming* AppPort capabilities and events, as the Activepieces piece already does.

### Recommendation

1. Do **not** create `@appport/iot`.
2. Add a **Home Assistant adapter to the existing `@appport/physical`**, plus a snapshot step that turns HA's registries into the physical configuration the operator reviews.
3. Defer Node-RED exposure behind a one-day spike, and consider the consumer-direction node package first.

---

## B. Platform capability matrix

Classification: **ALREADY EXISTS**, **INCOMPLETE**, **COMMUNITY**, **MISSING**, **UNKNOWN**.

### B.1 Home Assistant

| Concern | Home Assistant | Evidence |
|---|---|---|
| Discovery of things | **ALREADY EXISTS** (rich) | Entity, device, area, floor and label registries over WebSocket. Reads are not admin-gated; mutations are `@require_admin` [SRC: `components/config/*_registry.py` per agent read]. The entity registry dict includes `labels` and `options` [SRC: `helpers/entity_registry.py` ~L405–421]. |
| Description of operations | **ALREADY EXISTS** | `get_services` returns `service.async_get_all_descriptions`: name, description, `fields` with selectors, `target`, `response` [SRC: `helpers/service.py`]. `supported_features` per entity. |
| Execution | **ALREADY EXISTS** | WS `call_service` (with `target` and `return_response`); REST `POST /api/services/{d}/{s}` [SRC: `websocket_api/commands.py`, `components/api/__init__.py`]. |
| Events | **ALREADY EXISTS** for clients | WS `subscribe_entities` and `subscribe_events`. A non-admin may subscribe to `state_changed` (read-filtered) and the registry-updated events in `SUBSCRIBE_ALLOWLIST` [SRC: `auth/permissions/events.py`, verified by me]. |
| Events to agents | **MISSING** | `mcp_server` has no notifications or subscriptions [SRC]. No community HA MCP server offers MCP subscriptions [META/README]. |
| Permissions | **INCOMPLETE** | Admin / user / read-only groups. `USER_POLICY` = `{entities: True}`, so any non-admin token controls every entity [SRC]. Entity `POLICY_CONTROL` is enforced in entity service calls but is all-allow for normal users. |
| Agent exposure control | **ALREADY EXISTS**, but coarse | Assist exposure per entity, in `exposed_entities.py`. `KNOWN_ASSISTANTS` is hardcoded to Alexa, Google and `conversation` [SRC]. `expose_new` defaults on for Assist; lights, switches, covers etc. are exposed by default [SRC]. Reading the exposure list (`homeassistant/expose_entity/list`) is `@require_admin` [SRC, verified by me]. |
| Native agent support | **ALREADY EXISTS** | `mcp_server`: Streamable HTTP `/api/mcp`, OAuth (`/.well-known/oauth-authorization-server`, RFC 9728), the `assist` API (intents, scripts, GetLiveContext), and an admin-only `homeassistant` API (`search_actions`, `call_action`, config tools). Options: `require_admin`, `read_only` [SRC]. **UNKNOWN:** which stable release first shipped the admin API and `read_only`. This tree is 2027.1.dev. |
| Extension point for agents | **ALREADY EXISTS** | `helpers/llm.py async_register_api(hass, api)`. Integration `llm.py` platforms add tools. Registered APIs are served by `mcp_server` automatically [SRC]. |
| Consuming external MCP | **ALREADY EXISTS** | `components/mcp` registers each remote MCP server as an LLM API [SRC]. |

### B.2 Node-RED

| Concern | Node-RED | Evidence |
|---|---|---|
| Discovery of things | **INCOMPLETE** | Admin `GET /flows` returns everything, including function code. In-process, `RED.nodes.eachNode`, the `flows:started` event, and `RED.nodes.linkcallTargets` (every link-in: `{id, name, flowId, flowName}`) [SRC: `runtime/lib/nodes/index.js:202-339`]. |
| Description of operations | **MISSING** | Tab or subflow `label` + free markdown `info`, node names, http-in url/method. No input/output schema; `msg` is untyped. Node `defaults` live in client-side HTML [SRC]. |
| Execution | **INCOMPLETE** | No "execute flow" API. `POST /inject/:id` (`inject.write`) is fire-and-forget, returns 200/404/500, and works on inject nodes only [SRC: `20-inject.js:179`]. Request/response is possible through http-in/http-response, or link-call to a link-in that ends in `link out` mode `return` (30 s default) [SRC: `60-link.js:96-176`]. |
| Events | **INCOMPLETE** | Runtime bus (`flows:*`, `node-status`, `runtime-event`). Debug output goes over `/comms`, the editor's private websocket (admin token plus `status.read`), which is not a public API [SRC]. Messaging hooks (`onSend`, `onComplete`) work in-process [SRC: `util/lib/hooks.js`]. |
| Permissions | **INCOMPLETE** | **No auth by default** (`adminAuth` is unset in default settings) [SRC: `editor-api/lib/auth/index.js:91-105`]. Scopes are whole-instance (`flows.write`, …) with no per-flow scoping. `flows.write` and `nodes.write` amount to remote code execution (function/exec nodes, npm install). `httpNode` has separate basic auth or middleware. |
| Native agent support | **MISSING** | Nothing in core. No evidence of a roadmap; the GitHub search was partially blocked, so I rate the roadmap **UNKNOWN**. |
| Community agent support | **COMMUNITY**, opt-in or admin-wrapper | See §C. |
| Extension point | **ALREADY EXISTS** | npm modules (`package.json` `"node-red": {nodes, plugins}`) get `RED.httpNode`, `RED.httpAdmin`, `RED.events`, `RED.hooks`, `RED.nodes.*` and `RED.plugins` [SRC: `registry/lib/util.js:65-133`]. |

---

## C. Existing solution inventory

Maintenance dates are git HEAD or npm publish dates. Star counts are approximate, from GitHub pages; the GitHub API was blocked.

| Project | Platform | Discovery | Operation | Events | Permissions | Maintenance | Kind / limitations |
|---|---|---|---|---|---|---|---|
| HA core `mcp_server` [SRC] | HA | Tools of the selected LLM APIs; one live-context resource | Assist intents, exposed scripts; admin: any action | **None** | HA user token or OAuth; `require_admin`, `read_only` | Core, active | Real capability integration, bounded by Assist exposure. No events, no per-client policy. |
| HA core `mcp` client [SRC] | HA | Tools of a remote MCP server | Gives them to HA conversation agents | None | OAuth via application credentials | Core, active | Consumer direction. **An AppPort app served by `@appport/mcp` is already consumable here with zero code.** [INFERENCE: not tested] |
| HA `llm.async_register_api` [SRC] | HA | Whatever a custom integration registers | — | — | `requires_admin` | Core | The additive in-HA seam (e.g. skye-harris/llm_intents uses it) |
| homeassistant-ai/ha-mcp [META, README] | HA | ~85 tools: entities, automations, dashboards, logs | Broad admin operations | No subscriptions found | Long-lived or admin token | HEAD 2026-12-28, ~8.6k stars | Admin/REST/WS wrapper for "AI administers HA". De facto leader. |
| voska/hass-mcp [META] | HA | Entities, search, history | `call_service`, restart | None | Long-lived token | HEAD 2026-12-28, ~350 stars | Wrapper |
| tevonsb/homeassistant-mcp [META] | HA | Devices, add-ons, HACS | Device control, add-on install | Non-MCP SSE side channel | Token | HEAD 2026-01-25 | Wrapper; slowing |
| allenporter/mcp-server-home-assistant [META] | HA | — | — | — | — | HEAD 2025-03-02 | Superseded by core `mcp_server` |
| jekalmin/extended_openai_conversation, acon96/home-llm [META] | HA | Exposed entities | Through a conversation agent | None | In-HA | Active (2026-10/11) | Agents inside HA, not an agent-facing interface |
| zachowj/node-red-contrib-home-assistant-websocket [META] | HA↔NR | HA entities and events into NR | NR calls HA actions | Yes, into flows | HA token | HEAD 2026-12-28, ~44k downloads/month | Platform bridge; not an agent interface |
| @frtnbach/node-red-contrib-mcp-server [META, README] | NR | `ftb-mcp-in` nodes declare tools with JSON Schema | Runs the flow; validates arguments | None mentioned | OAuth resource server, claims and scope | 4.2.4, HEAD 2026-12-27, ~1.5k downloads/month | Most mature flow-as-tool. **Requires new nodes per flow.** Frequent breaking changes. |
| @olykov/node-red-mcp-server [META, README] | NR | `nr-mcp-tool` nodes; optional read-only `get_flow` | Runs the flow | No | OIDC, PKCE | 4.5.0, 2026-11-29 | Opt-in nodes; NR ≥ 5 |
| FlowFuse MCP nodes [docs] | NR | Tool, resource and prompt nodes | Flows wired to tool nodes | Unknown | FlowFuse auth | Changelog 2025-10 | FlowFuse customers only, not public npm. Opt-in nodes. |
| karavaev-evgeniy/node-red-mcp-server, fx/mcp-node-red, @mysterysd/node-red-mcp, @supcon-international/… [META] | NR | Flows, nodes, settings | **Edit or deploy flows, install modules**, trigger inject | mysterysd reads `/comms` | Admin token | Mixed; several stale | Admin-API wrappers. An unsafe operating boundary. |
| node-red-contrib-mcp, @gybdev/node-red-llm-tool-agent, node-red-contrib-ai-agent [META] | NR | — | NR as MCP client or LLM host | — | API keys | Mixed | Consumer direction; not agent-facing |
| FlowFuse/nr-assistant [META] | NR | — | Editor copilot | — | FlowFuse account | Active | Not an agent interface |

**Findings across the inventory:**

- **No project auto-exposes existing Node-RED flows.**
- **No project on either platform offers MCP-level event subscriptions.**
- **No project exposes both platforms through one common capability model.**
- Most HA servers wrap admin APIs with long-lived tokens. That is the opposite of least privilege.

---

## D. AppPort architecture recommendation

### D.1 What AppPort already provides (verified in source)

| Need | Already in AppPort | Where |
|---|---|---|
| Provider packaging, start, credentials from host custody, lifecycle | `defineProvider` / `instantiateProvider`, `appport.provider/2` | `appport/packages/core/src/providers.ts`, `provider-contract.ts` |
| Capability registry and manifest | `CapabilityRegistry` | `core/src/registry.ts`. **Register-only: no unregister and no manifest-changed signal.** |
| Input/output schemas, effect, authorization contract | Manifest §15.0 | `spec/appport-1.0.md` |
| Authorization before execution, delegated grants, approvals | §8.2, §12, `@appport/authorization` | |
| Effect lifecycle, unknown outcomes, reconciliation | §13.5, `context.effect.begin()` | `core/src/providers.ts` |
| Events and a resumable event log | §11, `createApplication({ eventLog })` | |
| MCP projection, with events as subscribable resources | §18.6, `@appport/mcp`, `@appport/mcp-bridge` | |
| **A contract for devices and things** | **`appport.resources/1`** | `appport/spec/resources-1.md` |
| **A provider implementing it** | **`@appport/physical` 0.2.1 (unreleased)**: hub, MQTT and HTTP adapters, typed per-resource capabilities | `appport-services/providers/physical` |
| Per-resource typed tools for MCP clients | `@appport/physical/typed` | `providers/physical/src/typed.ts` |
| Precedent for an automation-platform integration | Activepieces piece (consumer direction) | `appport-services/integrations/activepieces` |

Two decisions already recorded in `docs/integrations/PHYSICAL_CONNECTIVITY.md` §3 constrain this work:

- "Dynamic registration of devices: **not done**. A second authority on what may be reached. Configuration is the grant; discovery lists candidates."
- "A package or product per protocol: not done. An adapter is about 200 lines."

### D.2 Why not one `@appport/iot`

| Question | Home Assistant | Node-RED |
|---|---|---|
| What is exposed | **Things**: entities with state, devices, areas | **Procedures**: flows / subroutines with untyped `msg` |
| Fitting AppPort contract | `appport.resources/1` (already exists) | Plain capabilities (no resource semantics) |
| Where it must run | **Outside HA.** HA integrations are Python; AppPort's runtime is TypeScript. HA's WebSocket API gives everything needed to a non-admin token. | **Inside the NR runtime.** Safe invocation and descriptions exist only in-process (`linkcallTargets`, `getNode`, hooks). From outside, only the admin API (RCE-grade) or user-built HTTP endpoints remain. |
| Source of schemas | HA service descriptions (`fields`, selectors) | None; must be authored |
| Auth surface | HA user tokens and groups | `adminAuth` / `httpNodeAuth`, whole-instance scopes |

**The shared part is the AppPort contract, which already exists** (`@appport/core` plus `appport.resources/1`). A common "IoT" layer on top would:

- duplicate `@appport/physical`'s hub;
- force Node-RED flows into a device vocabulary they don't fit;
- ship Node-RED plugin code to HA users and the reverse.

The two platforms differ in hosting model, language boundary, schema source and auth. **Recommendation: two independent deliverables, no shared package beyond what AppPort already publishes.**

1. **Home Assistant:** a `homeassistant` adapter inside `@appport/physical`, not a new package. It follows the recorded rule that adding a protocol is adding an adapter.
2. **Node-RED (deferred):** a separate Node-RED plugin package, e.g. `@appport/node-red`, with `package.json` `"node-red": {"plugins": …}`, using `@appport/core` / `@appport/server` directly.

### D.3 Home Assistant: how it fits today's code

**External companion (provider process), connecting to HA's WebSocket API** with a token for a dedicated non-admin HA user.

Two steps keep the existing "configuration is the grant" rule intact.

**1. Snapshot (discovery, automatic).** A command reads, as a non-admin:

- the HA registries (entities, devices, areas, floors, labels);
- `get_services`, and states for `supported_features`.

It selects entities carrying an HA **label** the operator chose (e.g. `appport`) and writes an `@appport/physical` configuration:

- One resource per entity: `id` from the entity id, `type` from the domain/device class, `location` from area and floor, `name`.
- `properties` from state attributes.
- `capabilities` from the entity's domain services that its `supported_features` allow, with input schemas translated from service `fields` and selectors.
- `effect` per a fixed domain table (§F).

The operator reviews and commits the file. A diff on the next snapshot shows what changed.

**Why a label, not Assist exposure:**

- Reading the exposure list requires admin [SRC]. A label is readable by a non-admin token.
- `KNOWN_ASSISTANTS` cannot take an `appport` entry without an upstream change [SRC].
- Assist exposes lights, switches and covers by default. Reusing it would expose things by default, which the brief rules out.
- An HA label is set in HA's own UI by an HA admin, so the decision stays with the platform's owner.

**2. Adapter (operation, events).** `adapters/homeassistant.ts` implements the existing `Adapter` interface (`start`, `send`, `close`, sink) [SRC: `providers/physical/src/adapters/adapter.ts`]:

- `start`: open the WebSocket (Node ≥ 22 has a global `WebSocket`; physical requires Node ≥ 26), authenticate, and `subscribe_entities` for the configured entities only. Map state into `state.reported` and `availability.changed` (`unavailable` / `unknown` HA states map to the resource contract's availability values).
- `send`: `call_service` with `target: {entity_id}` taken **from configuration, never from caller input**, as resources-1 §8 requires ("Offer an address: never").
- Outcome:
  - An HA success result means HA's service handler returned. That is not device confirmation, so report it as `sent` (`confirms: false`). Never report `completed` from it.
  - A WebSocket drop after sending is `unknown` (`EFFECT_OUTCOME_UNKNOWN`) and is **not** retried.
  - [INFERENCE] A later `state_changed` matching the request could support `verify`. Leave that out of the first cut.

What this changes in existing code:

- `config.ts` connection `protocol` enum gains `"homeassistant"`; a resource's `state` and `target` become entity ids and service names for that protocol.
- The adapter is about 200–300 lines.
- **No change to `@appport/core`, the protocol, `appport.resources/1`, or any HA code.**

**Agent surface.** The host uses `@appport/physical/typed` plus `@appport/mcp`:

- Agents see typed tools (`physical.kitchenlight.turnon` with HA-derived schema) and event resources they can subscribe to (§18.6).
- They also get the generic `physical.resources.list/get/state` with the area and device graph.
- Actuation is refused to agent principals unless the operator sets `agents: true` per capability (resources-1 §4).

**Security note, to be stated plainly to users.** The HA token is *not* a tight boundary: a non-admin HA user may call services on every entity [SRC]. The real boundary for agents is:

- the committed configuration (which entities and capabilities exist at all);
- the AppPort authorizer (who may read, advise or actuate);
- the agents rule.

The token lives in the host's custody (`connection-N` credential) and never reaches an agent.

**Considered and rejected for HA:**

| Option | Why not |
|---|---|
| Another HA MCP server | Duplicates core `mcp_server` and `ha-mcp` |
| A Python HACS integration registering an LLM API | It would put AppPort semantics behind HA's MCP server, which has no events and no per-client authority. It would also need a Python AppPort runtime; only `examples/independent-python-server` exists, an example rather than a runtime. |
| Live, dynamic registration from labels | Contradicts the recorded physical decision, and the registry is register-only. Revisit only if snapshot churn proves painful in use. |
| REST adapter / existing HTTP adapter | Physical's HTTP adapter posts caller input bare to a path and cannot inject `entity_id` from configuration. It also polls instead of subscribing. |

### D.4 Node-RED: what would fit, and why it is deferred

Proposed placement: an in-runtime plugin. A WebSocket client from outside cannot do it safely, because outside access means the admin API.

- **Candidates:** `RED.nodes.linkcallTargets` (link-in subroutines) and http-in nodes, listed for the operator in a sidebar. Nothing becomes callable by being found, matching resources-1 §8.
- **Opt-in and description:** stored **in the flow itself**, so it travels with the flow file and version control and adds no new store. The obvious place is the link-in node's existing `info` field, holding a fenced JSON block with `name`, `description`, `input` / `output` JSON Schema, `effect` and `agents`.
- **Invocation:**
  - Either call the link-in through the link-call mechanism (`returnLinkMessage`, an **internal**, undocumented contract), or loop back through the flow's own http-in route (public, but subject to `httpNodeAuth`).
  - This choice needs a spike. It is the main technical risk.
- **Serving:**
  - An AppPort server mounted on `RED.httpNode` (not `httpAdmin`, whose auth is the editor's), with its own bearer configuration and authorizer.
  - Events come from status, complete or catch output of exposed flows only, through messaging hooks.

**Why deferred:**

1. Every capability still needs a human-written schema. That is the same per-flow work as `@frtnbach/node-red-contrib-mcp-server`'s `ftb-mcp-in` node, so "less integration work" is only marginally true.
2. The cleanest invocation path rests on an internal contract.
3. The higher-value Node-RED contribution is likely the **consumer direction**: nodes to call AppPort capabilities and trigger on AppPort events. That mirrors the existing Activepieces piece, gives Node-RED users every AppPort application and device (including HA through `@appport/physical`), and has no schema-authoring problem because AppPort manifests already carry schemas.

---

## E. Proposed user experience (Home Assistant, first cut)

1. **In HA:** create a user `appport` (not admin) and a long-lived token for it. Put the label `appport` on the lights, covers and sensors an agent may see.
2. **On the host** (FeltKit, AppPort Services, or a small Node process with `createApplication` + `@appport/mcp`):

   ```bash
   npx @appport/physical homeassistant snapshot --url https://ha.local:8123 --label appport > physical.config.json
   ```

   (Hypothetical command; it does not exist.) Review the file: each entity, its location, its capabilities with effects. Commit it. Set the token as the connection credential in the host's custody.
3. **Discovery:** an agent connected to the host's `/mcp` lists typed tools and reads `physical.resources.list`, filtered by location (area).
4. **Operation:**
   - Reads work for any principal granted `physical.read`.
   - Actuation needs `physical.actuate` (or a grant on `input.resource`) **and** `agents: true` on that capability.
   - Every call needs an idempotency key. The result is `sent` or `unknown`, never an invented `completed`.
5. **Events:** the agent subscribes to `appport://events/physical.kitchenlight.state.reported` (or reads the event log with a cursor). Availability changes arrive as `availability.changed`.
6. **Change:** a new device in HA appears only after it is labelled *and* the snapshot is re-run and committed. Removing the label and re-snapshotting removes it.

---

## F. Concrete contribution scope (first contribution)

**Proving claim.** An agent can find labelled HA entities with area context, read their state, subscribe to their changes, and switch a light, all through the same `appport.resources/1` contract as an MQTT pump. Authority is per capability, and no HA code changes.

### Repositories and integration points

| Repository | Path | Change |
|---|---|---|
| rkendel1/appport-services | `providers/physical/src/adapters/homeassistant.ts` | New adapter (WebSocket: auth, `subscribe_entities`, `call_service`) |
| rkendel1/appport-services | `providers/physical/src/config.ts` | `protocol: "homeassistant"`; per-protocol validation of `state` / `target` |
| rkendel1/appport-services | `providers/physical/src/homeassistant/snapshot.ts` (+ a bin entry) | Registries and services to config; selector-to-JSON-Schema translation for a fixed selector subset |
| rkendel1/appport-services | `providers/physical/README.md`, `docs/integrations/PHYSICAL_CONNECTIVITY.md` §7 | Documentation |
| rkendel1/appport | none | No change expected. If one turns out to be needed, that is a finding to report, not a reason to add API. |
| home-assistant/core | none | Uses existing WS commands: `auth`, `get_services`, `get_states`, `subscribe_entities`, `call_service`, `config/entity_registry/list`, `config/device_registry/list`, `config/area_registry/list`, `config/floor_registry/list`, `config/label_registry/list` |

### HA domains and effects initially supported

| Domain | Read | Capabilities | Effect |
|---|---|---|---|
| `sensor`, `binary_sensor` | state, attributes | none | — |
| `light` | state, brightness, color | `turn_on` (brightness, color_temp fields), `turn_off` | actuation |
| `switch`, `fan` | state | `turn_on`, `turn_off` | actuation |
| `cover` | state, position | `open_cover`, `close_cover`, `set_cover_position` | actuation |
| `notify` / `persistent_notification` | — | `create` | advisory (optional) |

### Explicitly excluded

- `lock`, `alarm_control_panel`, `siren`, `camera` streams.
- Scripts, automations and scenes. Scripts can run arbitrary actions; they need a separate decision on effect classification.
- Any admin-only command: `fire_event`, `execute_script`, templates, config, expose.
- Live re-registration.
- Device confirmation (`completed`) and `verify`.
- An MCP server of our own (the host's `@appport/mcp` serves it).
- Node-RED.
- FeltDB.

### Testing strategy

- **Contract tests** against a real HA instance. Use the official `ghcr.io/home-assistant/home-assistant:stable` container with the built-in `demo` integration, which gives deterministic lights, covers, sensors and areas. Create the non-admin user and token through HA's onboarding and auth APIs in setup.
- **Conformance:** run `@appport/testing` `provider-conformance` against the provider configured for HA, as for MQTT (`providers/physical/test/contract.test.ts`).
- **Failure and boundary cases** (each a test):
  - an unlabelled entity is absent from the snapshot;
  - caller input cannot change the target entity;
  - actuation by an agent principal is refused without `agents: true`;
  - an invalid service field is refused before anything is sent;
  - a WebSocket drop after send yields `EFFECT_OUTCOME_UNKNOWN` and no resend;
  - reconnection resubscribes and reports `unavailable` meanwhile;
  - a 401 on a revoked token is reported as disconnected, not as a device failure;
  - the same idempotency key returns the same invocation id.
- **Snapshot tests:** a fixed set of `get_services` fixtures maps to expected schemas. Snapshot the selector-translation table.
- **Run in CI** with the container. If CI can't host it, mark those tests as requiring Docker rather than skipping them silently.

### Upstream contribution strategy

- **Home Assistant:** none required. This is deliberate.
- **Optional and independent:** contribute MCP resource subscriptions (state notifications) to HA's own `mcp_server`. This would benefit every HA user and **would reduce AppPort's HA increment to authority and portability**. Weigh it honestly; it is the ecosystem-positive move.
- **Not** proposing an `appport` entry in `KNOWN_ASSISTANTS`; the label covers it.
- **Node-RED:** none until the spike decides the invocation path. If `returnLinkMessage` is chosen, ask the maintainers on the forum to make link-call targets a supported plugin API before depending on it.

### Release and distribution

- Ship within `@appport/physical`, which is unreleased at 0.2.1. Add the adapter before its first release, or as a minor version.
- The snapshot command ships as a bin of the same package.
- No HACS or Node-RED Flow Library listing for the first cut.
- Publishing goes through the existing `npm run publish:packages` in appport-services.

---

## G. FeltDB

**Not needed and not recommended** for this integration:

- Capability metadata: the committed configuration plus the manifest.
- Event history:
  - HA's recorder already keeps state history.
  - AppPort's `eventLog` interface lets a host supply durable storage.
  - `resources-1` §8 says event storage belongs to the consuming application.
- Execution records: the host's effect recorder (AppPort Services already has its own).
- Cross-platform state and workflow memory: no concrete requirement found.

A host that already uses FeltDB (AppPort Services, FeltKit) will store records there as it does for every provider. The integration must not and need not depend on it.

---

## H. Evidence and gaps

### Verified in source

- HA:
  - `mcp_server` has no events.
  - `SUBSCRIBE_ALLOWLIST` includes `state_changed` and registry events.
  - The expose commands are `@require_admin`.
  - The entity registry dict carries `labels` and `options`.
  - `USER_POLICY = {entities: True}`.
  - `async_register_api` exists.
- Node-RED:
  - No execute API; inject endpoint semantics.
  - `linkcallTargets`.
  - Admin auth off by default.
  - The plugin API surface.
- AppPort:
  - The registry is register-only.
  - `appport.resources/1` and `@appport/physical` adapter interface, config enum, and HTTP adapter behaviour.
  - MCP event-resource projection in the spec.

### Claims from READMEs or docs (not verified)

- Community package capabilities and maturity.
- FlowFuse MCP node tier.
- ha-mcp tool count.

### Unknown or untested

- Which stable HA release first shipped the admin `homeassistant` LLM API and `read_only`. The tree read is 2027.1.dev.
- Whether `config/entity_registry/list` handler gating matches what the agent report says. I verified the fields, not the decorator, because the `config` component was not in my sparse checkout.
- Whether `@appport/mcp` + HA's `mcp` client interoperate (consumer direction). [INFERENCE]
- The Node-RED upstream AI roadmap; the GitHub search was blocked mid-run.
- Selector-to-JSON-Schema fidelity for HA's full selector set. The first cut uses a fixed subset.
- Whether HA's success result for `call_service` ever implies device confirmation. Assumed **no**.

### Decisions for the reviewer

1. Accept "label + reviewed snapshot" over live registration from HA. It keeps the recorded physical rule; live registration would change it.
2. Accept that HA's token is not the agent boundary, and that the committed configuration plus AppPort authority is.
3. Node-RED: spike exposure, or build the consumer-direction nodes first.
4. Whether to also offer subscriptions upstream to HA's `mcp_server`.
