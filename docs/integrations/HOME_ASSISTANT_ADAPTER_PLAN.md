# Home Assistant adapter for `@appport/physical`: implementation plan

Status: **M0–M4 done (§20–§24). M5 and M6 are later work, not started.** December 2026.

Follows `NODE_RED_HOME_ASSISTANT_INVESTIGATION.md`.

Inspected at:

| Source | Version | How |
|---|---|---|
| appport-services | `2841a72` | Source read |
| appport | `7e75700` | Source read |
| home-assistant/core | `dev` `05862a31f2f9` (2027.1.0.dev0) | Source read |
| home-assistant/core | Release tags 2025.1.4 through 2026.12.4 | Probed with `git show <tag>:<path>` |

Labels: **[SRC]** read in source; **[TAG]** checked at a release tag; **[INFERENCE]** not tested; **[TO VERIFY]** step 0 of the work.

---

## 0. Summary

`@appport/physical` gains a third adapter, `homeassistant`, beside `mqtt` and `http`. It also gains a snapshot command that turns labelled Home Assistant entities into ordinary physical configuration, which the operator reviews and commits.

What does not change:

- the hub, the capabilities, the manifest;
- the `appport.resources/1` contract;
- `@appport/core`;
- Home Assistant itself.

An application or agent that already uses `physical.*` sees Home Assistant entities as resources like any other.

The adapter uses Home Assistant's WebSocket API with a dedicated **non-admin** user.

Home Assistant's native MCP server cannot be the operation interface today (§2). The adapter is shaped so the transport could be swapped later without touching configuration.

---

## 1. The four evidence gaps, resolved

### 1.1 Non-admin entity registry access: **readable, unfiltered** [SRC]

- `config/entity_registry/list`, `list_for_display`, `get` and `get_entries` carry no `require_admin` (`components/config/entity_registry.py` L43–175). The same holds for `config/device_registry/list`, `config/area_registry/list`, `config/floor_registry/list` and `config/label_registry/list`.
- Every mutation is `@require_admin` (`…/update`, `…/remove`, `…/create`, `…/delete`).
- `list` returns **every** registry entry's `partial_json_repr`, with no per-user filtering. That is `as_partial_dict`, which includes `area_id`, `device_id`, `labels`, `options`, `disabled_by`, `hidden_by`, `entity_category`, `platform` and `unique_id` (`helpers/entity_registry.py` L394–448).
- Limitation: entities without a `unique_id` (some YAML-defined ones) have **no registry entry**. So they have no labels and no area, and the snapshot cannot select them. That is acceptable, and reported (§6).

### 1.2 Non-admin event subscriptions: **`state_changed` and registry events allowed** [SRC]

- `subscribe_events` refuses a non-admin unless the type is in `SUBSCRIBE_ALLOWLIST` (`websocket_api/commands.py` L201–233, `auth/permissions/events.py`).
- The allowlist includes `state_changed`, `entity_registry_updated`, `device_registry_updated`, `area_registry_updated`, `floor_registry_updated`, `label_registry_updated`, `service_registered` and `service_removed`.
- `state_changed` is forwarded through a per-user `POLICY_READ` check.
- `subscribe_entities` (L510–564) is available to non-admins. It accepts `entity_ids`. It registers the listener **before** serialising the initial states, so there is no gap between snapshot and diffs.
  - It sends compressed frames: `a` add, `c` change, `r` remove, with keys `s`, `a`, `lc`, `lu`, `c` (`websocket_api/messages.py` L43–45, `const.py` L935–939).
- Admin-only, and not used: `subscribe_trigger`, `execute_script`, `fire_event`, `/api/stream`.

Limitations:

- No replay. A disconnected client misses intermediate changes.
- HA closes a connection whose outbound queue reaches `MAX_PENDING_MSG = 4096` (`websocket_api/const.py` L29, `http.py` L225).

### 1.3 Stable release with native MCP: **2025.2, and the features arrived in steps** [TAG]

Each feature was checked by its first presence at release tags:

| Feature | First stable release |
|---|---|
| `mcp_server` integration (SSE) | **2025.2** (absent in 2025.1.4) |
| Streamable HTTP `/api/mcp` | **2025.11** |
| RFC 9728 protected-resource metadata | **2026.4** |
| Per-API endpoint `/api/mcp/{api_id}` | **2026.8** |
| `require_admin` option | **2026.10** |
| `read_only` option; admin `homeassistant` LLM API (`CallActionTool`) | **2026.11** |
| MCP subscriptions or notifications of any kind | **None, through 2026.12.4 and dev.** `server.py` lists one static resource (`homeassistant://assist/context-snapshot`); `http.py` only acknowledges client notifications. |

### 1.4 Labels and exposure settings: **labels readable by non-admins and set only by admins; exposure readable but incomplete** [SRC]

- **Labels:**
  - Registry since before 2025.1 [TAG].
  - Assigned to entities through `config/entity_registry/update` `labels`, which is `@require_admin` (L178–200).
  - The label set is managed through `config/label_registry/create|update|delete`, all `@require_admin`.
  - Labels are read through the entity registry list (non-admin) and `config/label_registry/list` (non-admin).
  - **So a label is a decision only an HA administrator can make, and the provider's non-admin user can read it.**
- **Exposure:**
  - The `homeassistant/expose_entity/list` command and its siblings are `@require_admin` (`exposed_entities.py` L554–634).
  - **Correction to the investigation:** `async_should_expose` stores its result in `registry_entry.options[assistant]["should_expose"]` (L370–393). A non-admin can therefore read Assist exposure from `options.conversation` in `entity_registry/list`, but **only after HA has evaluated that entity once**. Absence means "default", and the default lives in `_default_should_expose`. Reimplementing it would copy HA policy.
  - Labels remain the right selector:
    - an explicit opt-in;
    - not on by default (Assist's `expose_new` is);
    - independent of voice-assistant choices.

### 1.5 Further facts the design rests on [SRC]

- **`call_service` is blocking with no server-side timeout.** It answers `{context}` (plus `response` if asked), or an error (`commands.py` L323–409):
  - `not_found`
  - `invalid_format`
  - `service_validation_error`
  - `home_assistant_error`
  - `unauthorized`
  - `unknown_error`
- **The `Context` is generated by HA** (`connection.py` L124–126: `Context(user_id=…)`). A client cannot supply a correlation id, and HA has no idempotency.
- **`auth_ok` and `auth_required` carry `ha_version`** (`websocket_api/auth.py` L38–40).
- **A rejected token calls `process_wrong_login`** (`websocket_api/auth.py` L104, L132), which feeds HA's IP ban. Reconnecting in a loop with a bad token can ban the provider's host.
- **A read-only group exists** (`GROUP_ID_READ_ONLY = "system-read-only"`, `auth/const.py`). It is assignable through admin WS `config/auth/create|update` `group_ids` (`components/config/auth.py` L89, L116). Whether the HA UI offers it is **UNKNOWN**.
- **Service descriptions** (`get_services`, non-admin) carry `fields` with `selector`, per-field `filter` (`supported_features` or `attribute`), and `target.entity` filters. Selector feature names are resolved to integer masks (`helpers/selector.py` `_validate_supported_features`). That the WS output carries integers rather than enum strings is **[TO VERIFY]** with captured fixtures.

---

## 2. Could HA's native MCP server be the operation interface?

**Not today; possibly later. The design keeps that door open without building toward it.**

| Requirement | Native MCP (2026.12.4 / dev) | WebSocket API |
|---|---|---|
| Address one entity by id, least privilege | `assist` tools are **intent-based** (`HassTurnOn` by name, area or domain). Name matching is not a deterministic target. `call_action` addresses by id but is **admin-only** (2026.11). | `call_service` with `target.entity_id`, non-admin |
| Structured failure classes | Tool result is JSON text; errors are not mapped to a stable taxonomy | Distinct error codes (§1.5) |
| State and events | **None.** One polled snapshot resource. | `subscribe_entities`, non-admin |
| Registries, service schemas for non-admins | Not exposed (YAML overview in prompt only) | All readable |

An MCP-based adapter would need WebSocket anyway for state and events, so it would use two channels where one suffices. It would also require an admin token, which is the opposite of what we want.

**The conditions under which MCP could carry operations:** HA's MCP server gains both of these:

- a non-admin, exposure- or label-bounded, entity-id-addressed action tool;
- resource subscriptions for entity state.

**Design constraint adopted now:** nothing in the configuration names the transport.

- A resource's `state` is an **entity id**.
- A capability's `target` is a **`domain.service`** name.

Those are HA's own identifiers, valid over WebSocket, REST or MCP. Swapping transport would be a new adapter file, with no configuration migration.

**Division of labour** (no duplication):

- HA's MCP server stays the right answer for "talk to my house" in a chat client.
- This adapter is for the things HA's MCP does not do:
  - events to agents and applications;
  - per-capability and per-resource authority with an agent rule;
  - outcome semantics (idempotency, unknown);
  - one portable contract shared with MQTT, HTTP and future OPC UA devices.

The adapter does not serve MCP itself. The host's `@appport/mcp` projects the provider's capabilities and events, as it already does for every provider (spec §18.6).

---

## 3. What `@appport/physical` already provides, and the exact seams

Reviewed:

- `src/config.ts` (236 lines)
- `src/hub.ts` (586)
- `src/adapters/adapter.ts` (54), `http.ts` (132), `mqtt.ts` (223)
- `src/provider.ts` (142), `src/typed.ts` (204), `src/contract.ts` (135)
- `test/support/harness.ts`, `test/contract.test.ts`
- `.github/workflows/ci.yml` (job `physical-provider`)

**Reused unchanged.** All of these are protocol-independent [SRC]:

- **Hub:**
  - tenancy and `NOT_FOUND` concealment (`#visible`);
  - availability levels (`#level`, `#assess`) and `availability.changed`;
  - readings from dotted `path`s (`#readings`, `at`), including schema validation and `state.reported` with `reportEverySeconds`;
  - the event queue with cursor acknowledgement and `dropped` (`readEvents`);
  - admission (`#admit`): effect class, agent rule, `requires`, input validation, refusal when `disconnected` or `unavailable`;
  - invocation ids (`invocationId`), the in-process repeat guard, `effect.begin()`, `NotSent` → `physical.NOT_DELIVERED`, other errors → unknown;
  - the `confirms: false` → `status: "sent"` path (`#run`), and `verify`.
- **Capabilities** (`provider.ts` `PHYSICAL_CAPABILITIES`): `physical.resources.list/get/state/resolve`, `physical.query/advise/actuate`, `physical.events.read`, `physical.discovery.list`, `physical.health`.
- **Typed projection** (`typed.ts`): per-resource named capabilities and events for MCP clients.
- **Start-time credentials** from custody (`PHYSICAL_CREDENTIALS`, `provider.ts` `start`).

**The seams:**

| Seam | What it is | Change |
|---|---|---|
| `Adapter` interface (`adapters/adapter.ts`) | `start()`, `send(resource, capability, command, signal) → DeviceReply \| null`, `close()`; `NotSent` = certainly not delivered | **Implement** `HomeAssistantAdapter` |
| `Sink` | `connected`, `disconnected(reason)`, `message({source, body, retained})`, `answered(source, up, detail)`, `candidates`, `log` | **Use as is.** `source` = entity id. |
| Adapter selection (`hub.ts` constructor, one line) | `c.protocol === "mqtt" ? Mqtt : Http` | Add the `homeassistant` branch |
| `connection.protocol` enum (`config.ts` L19) | `["mqtt", "http"]` | Add `"homeassistant"` |
| `compile()` address rules (`config.ts` `address`) | Path rules for http, topic rules for mqtt | Add entity-id and `domain.service` rules (§5.2) |
| `connectionUrl` | non-mqtt → `https:`/`http:`, loopback or `allowInsecure` | **Unchanged.** The HA URL is its base `https://host:8123`. |
| Credential description strings (`provider.ts`) | "…for MQTT, …for HTTP" | Add "the access token for Home Assistant" |

---

## 4. Home Assistant APIs and WebSocket commands used

All over `GET /api/websocket` (one connection per configured HA connection). **None needs admin.**

| Command | Used by | Purpose | Present in |
|---|---|---|---|
| `auth` `{access_token}` → `auth_ok {ha_version}` / `auth_invalid` | adapter, snapshot | Authenticate; record HA version | long-standing [SRC] |
| `subscribe_entities` `{entity_ids}` | adapter | Initial states plus diffs for configured entities only | 2025.1.4, 2026.12.4 [TAG] |
| `call_service` `{domain, service, target:{entity_id}, service_data}` | adapter | Actuation | long-standing [SRC] |
| `ping` | adapter | Liveness every 30 s; 10 s to answer | long-standing [SRC] |
| `subscribe_events` `{event_type: "entity_registry_updated"}` | adapter (M5 only) | Refresh discovery candidates | allowlisted [SRC] |
| `config/entity_registry/list` | snapshot (adapter in M5) | Entities, labels, area, device, disabled/hidden, unique id | non-admin [SRC] |
| `config/device_registry/list` | snapshot | Device name, manufacturer, model, area | non-admin [SRC] |
| `config/area_registry/list`, `config/floor_registry/list` | snapshot | Locations | non-admin [SRC] |
| `config/label_registry/list` | snapshot | Resolve the operator's label name to `label_id` | non-admin [SRC] |
| `get_services` | snapshot; adapter once after auth (§20.3) | Field schemas, selectors, feature filters | non-admin [SRC, fixture] |
| `frontend/get_translations` `{language, category: "services"}` | snapshot | Service and field names and descriptions. 2026.12.4 no longer puts them in `get_services`. | non-admin [fixture, both versions] |
| `get_states` | snapshot | `supported_features`, `supported_color_modes`, `device_class`, units, `min_color_temp_kelvin` and similar | non-admin, read-filtered [SRC] |

Not used:

- REST (`/api/…`): polling, no push.
- `/api/mcp` (§2).
- `subscribe_trigger`, `execute_script`, templates, exposure commands: all admin-only.

**Minimum supported HA version: 2025.1.** Every command above is present there [TAG for those probed; the rest are long-standing].

---

## 5. Interfaces to implement

### 5.1 `src/adapters/homeassistant.ts`: `HomeAssistantAdapter implements Adapter`

```ts
export interface HomeAssistantOptions {
  readonly name: string;                         // connection name
  readonly config: ConnectionConfiguration;      // protocol "homeassistant"
  readonly credential: string | null;            // the access token, from custody; required (compile refuses null)
  readonly resources: readonly CompiledResource[];
  readonly sink: Sink;
}
export class HomeAssistantAdapter implements Adapter {
  start(): void;      // connect → auth → subscribe_entities(entity ids of `resources`) → ping loop
  send(resource: CompiledResource, capability: CompiledCapability, command: DeviceCommand, signal: AbortSignal): Promise<null>;
  close(): Promise<void>;
}
```

- **Transport:** Node's global `WebSocket` (Node ≥ 22; physical requires ≥ 26). **No new runtime dependency.** The URL is derived as `wss|ws://<host>/api/websocket` from `connectionUrl(...)`.
- **Entity state to `Sink.message`:**
  - The adapter keeps the last full state per entity, applying `a`/`c` diffs.
  - On each change it emits `message({ source: entity_id, body, retained })`, where `body` is `{ state, value?, attributes, lu, lc, context }`. `value` is `Number(state)` when `state` is a finite number, else absent. HA reports sensor values as strings, and this gives a numeric property a deterministic place to read from.
  - `retained: true` for the initial `a` batch after (re)subscribing, so the hub records readings but does not emit `state.reported` for them.
  - After a **re**connect, an entity whose `lu` differs from the last one seen is emitted `retained: false`. The application then gets one `state.reported` with the current value and HA's timestamp (§10).
- **Availability:**
  - `state === "unavailable"` → `answered(source, false, "Home Assistant reports it unavailable")`, and no reading.
  - `r` (removed) → `answered(source, false, "removed from Home Assistant")`.
  - Any other state → `answered(source, true)` then `message(...)`.
  - `"unknown"` → `answered(source, true)` with no reading. HA has the entity but no value. Recording `"unknown"` as a reading would claim a value.
- **Connection:**
  - `auth_ok` → `connected()`.
  - Socket close or ping timeout → `disconnected("…")`, then reconnect with backoff: 1 s doubling to 60 s, with jitter.
  - `auth_invalid` → `disconnected("Home Assistant refused this credential")` and **no further attempts until the provider restarts** (§11).
- **`send`** (§12 for outcomes):
  - Refuse with `NotSent` when not authenticated.
  - Otherwise send `{ id, type: "call_service", domain, service, target: { entity_id: resource.config.state }, service_data: command.input }`.
  - Await the result or `signal`.
  - Success resolves `null` (capability is `confirms: false`, so the hub reports `sent`). Known-not-done errors throw `NotSent`. Anything else throws `Error`, which the hub reports as unknown.
- **The token** appears only in the `auth` frame. It never appears in logs, errors, `detail` strings, health or provenance.

### 5.2 `src/config.ts`: additions only

```ts
protocol: s.enum(["mqtt", "http", "homeassistant"] as const),
```

`compile()` rules for a `homeassistant` connection. Each refusal stops the start, as today.

- **Connection:**
  - `credential` is required: connecting without one fails auth and counts toward the IP ban.
  - `clientId`, `sessionExpirySeconds`, `pollSeconds`, `submitters` and `ca` are refused as not applicable. `ca` is refused because the global `WebSocket` takes no custom CA; see risks.
  - `discovery` accepts only `label:<label_id>` (M5).
- **Resource:**
  - `state` is required and must be an entity id `^[a-z0-9_]+\.[a-z0-9_]+$`. It is exclusive, so two resources on one entity are refused (the existing `exclusive` mechanism).
  - `availability`, `replies` and `events` (resource-declared) are refused: not applicable in the first cut.
- **Capability:**
  - `target` matches `^[a-z0-9_]+\.[a-z0-9_]+$` (`domain.service`), and its domain **equals the entity's domain**. A light cannot be configured to run `lock.unlock`.
  - `format` must be explicitly `"input"`. HA confirms handling, not the device, so `confirms: false` is stated, not defaulted.
  - `effect: "read"` is refused (no query support in the first cut).
  - `input.properties` must not contain `entity_id`, `device_id`, `area_id`, `floor_id` or `label_id`. The caller never chooses the target (resources-1 §8).

### 5.3 `src/hub.ts`: one branch

```ts
const adapter = c.protocol === "mqtt" ? new MqttAdapter({ ...options, receiveMaximum: this.#max })
  : c.protocol === "http" ? new HttpAdapter(options)
  : new HomeAssistantAdapter(options);
```

No other hub change. Provenance then reads `{ protocol: "homeassistant", source: "<entity_id>", time: "device" }`.

`time: "device"` means "time stated by the source". Here it is HA's `last_updated`, not the physical device's clock. The README must say so.

### 5.4 `src/homeassistant/`: snapshot (discovery to configuration)

```ts
export interface SnapshotOptions {
  readonly url: string;                 // HA base URL
  readonly token: string;               // from env or stdin, never argv
  readonly label: string;               // label name or id chosen by the operator
  readonly connection: string;          // connection name to write, e.g. "home"
  readonly credential: (typeof PHYSICAL_CREDENTIALS)[number];
  readonly previous?: PhysicalConfiguration;   // for the diff and stable ids
  readonly allowInsecure?: boolean;
}
export interface SnapshotReport {
  readonly added: string[]; readonly removed: string[]; readonly renamed: Array<{ from: string; to: string }>;
  readonly changed: string[];
  readonly skipped: Array<{ entity: string; reason: string }>;   // excluded domain, disabled, no state, unsupported selector …
  readonly haVersion: string;
}
export function snapshotHomeAssistant(options: SnapshotOptions): Promise<{ config: PhysicalConfiguration; report: SnapshotReport }>;
export function mapEntity(...): ResourceConfiguration | Skip;          // pure; table-driven (§8)
export function fieldsToSchema(...): JsonSchema | Skip;                // pure; selector subset (§8.3)
```

- **Pure functions** do all mapping, on captured fixtures. Only `snapshotHomeAssistant` touches the network.
- **Output** is validated with `physical.configuration.validate` **and** `compile()` before it is returned. An invalid snapshot is never written.
- **Output is deterministic:** sorted resources, sorted keys. The same HA state gives the same bytes, so `git diff` is the review.

---

## 6. Discovery-to-configuration workflow

1. **In HA (admin, once):**
   - Create a user `appport`: not admin, "local access only" if the provider runs on the LAN.
   - Sign in as it and create a long-lived access token.
   - Create a label (e.g. *AppPort*) and put it on the entities an application or agent may reach. Labelling is admin-only (§1.4), so the decision stays with HA's owner.
2. **Snapshot:** run on the host, never in CI with production tokens.

   ```bash
   HA_TOKEN=… npx @appport/physical homeassistant snapshot --url https://ha.example:8123 --label appport --connection home --credential connection-1 --previous physical.home.json > physical.home.json
   ```

   The report goes to stderr. It lists added, removed, renamed (matched by HA registry `id`, kept in `labels["ha.registry"]`) and changed resources, plus skipped entities with reasons. The exit code is `0` for no change and `3` for changes, so a scheduled check can alert on drift.
3. **Review and commit** `physical.home.json`. In particular, set `agents: true` on any actuation an agent may perform. The snapshot never sets it, and its default is `false` (config.ts `agents: k.agents ?? k.effect !== "actuation"`).
4. **Host:** load the file into the physical configuration, compose it with other connections in JS as `examples/plant/config.mjs` does, and put the token in custody as `connection-1`. Restart the provider.
5. **Change:** a newly labelled entity is reachable only after step 2 → 3 → 4. Configuration remains the grant (`PHYSICAL_CONNECTIVITY.md` §3, "Dynamic registration … not done").

M5 adds runtime drift visibility without changing that rule. With `discovery: "label:<id>"`, the adapter reports labelled-but-unconfigured entities as `Sink.candidates`. It refreshes on `entity_registry_updated`. They are visible through the existing `physical.discovery.list` and become nothing by it.

**What is skipped, and said in the report:**

- entities without a registry entry (no `unique_id`);
- `disabled_by` set;
- no state;
- domains outside §9;
- capabilities whose required fields use selectors outside §8.3.

---

## 7. Permission and authority model

| Layer | Holds | Decides | Notes |
|---|---|---|---|
| HA user `appport` (non-admin) | The token | What HA will do for it: **every non-admin service on every entity** (`USER_POLICY = {entities: True}`) [SRC] | **Not the agent boundary.** It bounds only admin functions. Recommend local-only. A read-only deployment can use the `system-read-only` group (no `call_service` on entities); whether the UI offers it is UNKNOWN (§1.5). |
| HA label | HA admin | Which entities the snapshot may consider | Read-only for the provider |
| Committed configuration | Operator | **The grant of reach:** which entities exist as resources, and which `domain.service` each may run, with which fields and bounds | Compile refuses cross-domain targets and caller-chosen targets |
| AppPort permissions | Host authorizer | `physical.read` / `physical.actuate` / `physical.consume` / `physical.monitor`; per-capability `requires` (e.g. `home.lights.operate`) | Under AppPort Services, grants on `input.resource` through AuthBoundry (physical README) |
| Agent rule | Configuration (`agents`) | Actuation refused to agent principals unless `agents: true` | Requires the host to mark agent principals (`attributes.agent === true` or FeltKit `feltkitType: "agent"`, hub `isAgent`). **A host that does not mark them voids this rule.** That is a deployment requirement and goes in the README. |
| Tenant | Configuration (`tenant`) | Another tenant's resources read as `NOT_FOUND` | Unchanged |
| MCP projection | Host (`@appport/mcp`) | Same authorizer, re-authorized at event delivery (spec §18.6) | Unchanged |

---

## 8. Entity-to-capability mapping

### 8.1 Resources

| HA source | Physical field |
|---|---|
| `entity_id` | `id` (SEGMENT allows `.` and `_`) and `state` (the address) |
| registry `id` (stable across renames) | `labels["ha.registry"]`, used to detect renames |
| name: `name ?? original_name`, prefixed with the device name when `has_entity_name` | `name` |
| domain + `device_class` | `type`, e.g. `device.light`, `device.cover.garage`, `sensor.temperature`, `sensor.binary.door`. `_` becomes `-`, because `type` has no `_`. |
| area (entity's, else its device's) | `location` = a generated `space.area` resource, `id: area.<area_id>`. Its own `location` is `floor.<floor_id>` (`space.floor`). |
| device `manufacturer`, `model` | `labels["manufacturer"]`, `labels["model"]` |

### 8.2 Properties (fixed per-domain table, read from `body`)

| Domain | Property ← path | Schema |
|---|---|---|
| all | `state` ← `state` | string (`enum` where the domain has one, e.g. `["on","off"]`) |
| `light` | `brightness` ← `attributes.brightness` | `anyOf [integer 0–255, null]` (null when off) |
| `light` | `colorTempKelvin` ← `attributes.color_temp_kelvin` | `anyOf [integer, null]` |
| `cover` | `position` ← `attributes.current_position` | `anyOf [integer 0–100, null]` |
| `fan` | `percentage` ← `attributes.percentage` | `anyOf [integer 0–100, null]` |
| `sensor` (numeric `device_class` or `state_class`) | `value` ← `value` | number, `unit` = HA's `unit_of_measurement` verbatim |
| `binary_sensor` | `state` | enum `on`/`off` |

`timePath: "lu"`. `reportEverySeconds` defaults to 1 for actuators and 30 for sensors; the operator can edit it.

### 8.3 Capabilities

There is a fixed allowlist of `domain.service` per domain (§9). A service is emitted for an entity only when HA's own description permits it:

- `target.entity.supported_features` and per-field `filter.supported_features` are checked against the entity's `supported_features`;
- `filter.attribute` (e.g. light `supported_color_modes`) is checked against its attributes.

The input schema is generated from HA `fields` through this selector subset. Every keyword is in config.ts `ENFORCED`, and every schema sets `additionalProperties: false`:

| HA selector | JSON Schema |
|---|---|
| `number {min,max,step}` | `integer` if `step` is integral, else `number`; `minimum`/`maximum` |
| `boolean` | `boolean` |
| `select {options}` | `enum` of option values |
| `color_temp {unit: kelvin, min, max}` | `integer`, bounds from the entity's `min/max_color_temp_kelvin` |
| `color_rgb` | `array`, 3 `items` integer 0–255, `minItems`/`maxItems` 3 |
| anything else | field omitted. If the field is `required`, the capability is skipped and reported. |

`advanced: true` fields are omitted. A per-domain field allowlist (§9) keeps tool surfaces small.

---

## 9. Supported device types and operations (first cut)

| Domain | Resource type | Capabilities (`target`) | Fields allowed | Effect |
|---|---|---|---|---|
| `light` | `device.light` | `turn_on`, `turn_off` | on: `brightness_pct`, `color_temp_kelvin`, `rgb_color`, `transition`; off: `transition` | actuation |
| `switch` | `device.switch[.<class>]` | `turn_on`, `turn_off` | — | actuation |
| `fan` | `device.fan` | `turn_on`, `turn_off`, `set_percentage` | `percentage` | actuation |
| `cover` | `device.cover[.<class>]` | `open_cover`, `close_cover`, `stop_cover`, `set_cover_position` | `position` | actuation |
| `sensor` | `sensor.<class>` | — | — | read via state |
| `binary_sensor` | `sensor.binary[.<class>]` | — | — | read via state |

Every capability is `format: "input"`, `timeoutSeconds: 10`, `agents` absent (so `false` for actuation).

**Excluded, with reasons:**

| Excluded | Why |
|---|---|
| `lock`, `alarm_control_panel`, `siren`, `valve`, `water_heater`, `climate` | Safety and cost. Climate is a candidate for a later cut with bounds. |
| `camera`, `media_player` | Streams and media are not resource state |
| `script`, `automation`, `scene`, `button` | Arbitrary actions behind one name; effect cannot be classified from metadata |
| Services with responses (e.g. `weather.get_forecasts`) | `read` capabilities are refused in this cut |
| `notify`, `persistent_notification` | Advisory, but not entity-targeted |
| `event` entities | Resource-declared events are deferred |
| Admin anything | Not reachable with the token anyway |

---

## 10. Event subscription architecture

```
HA state machine ──subscribe_entities(entity_ids)──▶ HomeAssistantAdapter ──Sink.message/answered──▶ Hub
  Hub: readings + state.reported (reportEverySeconds) + availability.changed ──▶ held queue (maxUnacknowledged)
  ──physical.events.read (cursor, at-least-once)──▶ application, or publishPhysicalEvents → application eventLog
  ──@appport/mcp──▶ agents subscribe to appport://events/physical.<resource>.state.reported (spec §18.6)
```

All of this except the adapter exists today (`hub.ts` `#readings`, `#assess`, `readEvents`; `typed.ts` `publishPhysicalEvents`).

- **One subscription per connection**, limited to configured entity ids. Volume stays far below HA's 4096-message close threshold. If HA closes for that reason anyway, it is a normal reconnect.
- **Delivery** is at-least-once from the hub's queue, within the process (existing). Event ids are assigned by the hub (`provenance.id: "assigned"`).
- **The gap is said, not hidden.**
  - While disconnected, HA's intermediate state changes are **lost**; HA offers no replay to non-admins.
  - On reconnect the adapter emits one non-retained message for each entity that changed, carrying HA's timestamp. The application learns the current value, not the path to it.
  - `physical.health` already reports `since` and `reconnects` per connection, and the adapter logs `gap from <t1> to <t2>`.
  - The README states plainly that this is a **current-state** stream, not a complete history. History is HA's recorder.
- `state.reported` is rate-limited by `reportEverySeconds` (existing behaviour). Intermediate values within a window are summarized, not queued.
- **No FeltDB.** Durable storage is the consuming application's, or the host's `eventLog` (spec §11.3).

---

## 11. Authentication and credential handling

- **Credential:** an HA long-lived access token in host custody as `connection-1..4`. For this protocol the value is the bare token, not `Bearer …`. It is read once at provider start (`provider.ts` `start`, unchanged), and a missing value refuses start (existing).
- **Snapshot:** the token comes from `HA_TOKEN` or stdin. It is never an argument (visible in process lists) and is never written to output. A test asserts its absence.
- **Rejected token:**
  - `auth_invalid` → `disconnected("Home Assistant refused this credential")`. `physical.health` reports `degraded`.
  - **No reconnect** until restart. HA counts each failure toward its IP ban (`process_wrong_login`).
  - A token revoked while connected is closed by HA. The next auth is refused and handled the same way.
- **Rotation:** create a new token in HA, replace it in custody, restart the provider, then revoke the old token. OAuth refresh tokens are out of scope for the first cut.
- **Transport security:**
  - `https://` is required unless loopback, or `allowInsecure` for a closed LAN (existing `connectionUrl` rule). Over plain `http` the token crosses the LAN in clear; the README says so.
  - Custom CAs are not supported in the first cut (no `ca`). Use a publicly trusted certificate or `NODE_EXTRA_CA_CERTS`.

---

## 12. Failure, timeout, reconnect and uncertain execution

These are the outcomes the adapter produces and the hub reports, using existing hub paths only.

| Situation | Adapter | Hub / caller sees | Retry by same key |
|---|---|---|---|
| Entity `unavailable` or removed, before sending | (availability already false) | `physical.UNAVAILABLE`, nothing sent (`#admit`) | allowed |
| Socket not authenticated at `send` | `throw new NotSent(…, true)` | `physical.NOT_DELIVERED` (effect failed) | runs again |
| `not_found`, `invalid_format`, `service_validation_error`, `unauthorized` | `throw new NotSent(…, false)` | `physical.NOT_DELIVERED`; HA validated before acting | runs again (and fails again) |
| Result `success` | `return null` | `status: "sent"` (HA's handler returned; **no device confirmation claimed**) | stored answer |
| `home_assistant_error`, `unknown_error` | `throw new Error(code)` | **unknown** (`EFFECT_OUTCOME_UNKNOWN`). The integration may have reached the device before failing. | unknown, not resent |
| Socket closed after the frame was handed to `ws.send` | `throw new Error("connection lost")` | unknown | unknown, not resent |
| `timeoutSeconds` elapsed (HA has no server timeout) | abort; the late result is logged and dropped | unknown | unknown, not resent |
| Caller cancels | as timeout | unknown | unknown |
| Ping unanswered 10 s | close socket → `disconnected`, reconnect with backoff | in-flight calls unknown; new calls `UNAVAILABLE` | — |

Notes:

- HA has **no idempotency and no client correlation id** (§1.5). The hub's per-process repeat guard and the host's idempotency store are the only protection, exactly as for MQTT `format: "input"` today.
- `verify` (existing) answers `unknown` for `sent`, which is honest. **M6 (later):** upgrade to `completed` when a `state_changed` arrives whose `context.id` equals the call's result context and the entity is not `assumed_state`. That is real evidence from HA, and it needs no contract change.

---

## 13. Compatibility and version strategy

- **HA:**
  - Minimum is **2025.1**, from presence at the 2025.1.4 tag of every command used.
  - The adapter logs `ha_version` from `auth_ok` and includes it in `physical.health` `detail` while connecting.
  - No version branching in code. A missing command is a start-time `disconnected` with the HA error, not a guess.
  - Tested against **2025.1.4** (minimum), **2026.12.4** (current stable) and **`beta`** (non-blocking, weekly).
- **Node:** ≥ 26, unchanged (physical's `engines`).
- **Package:** `@appport/physical` 0.2.1 (unreleased) → **0.3.0**, with `PHYSICAL_PROVIDER_VERSION` "0.3.0". Additive: existing configurations validate and behave identically. A test keeps that true.
- **Contract:** `appport.resources/1` is unchanged. `provenance.protocol` is already a free string (`contract.ts` L31).

---

## 14. Tests

The existing pattern is kept: `node:test`, `test/support/harness.ts` `host()` runs the provider in AppPort's own pipeline with `permissionAuthorizer` and `MemoryIdempotencyStore`.

### 14.0 Step 0: fixtures from real HA

`test/support/homeassistant/capture.mjs` (run by a developer, output committed) records from **2025.1.4** and **2026.12.4** containers with the `demo` integration:

- `get_services`;
- the registries;
- `get_states`;
- a `subscribe_entities` session (initial plus diffs);
- one frame of each `call_service` error class.

It settles the **[TO VERIFY]** items: integer feature masks, the shape of `c` (context), and translated names in `get_services`.

### 14.1 Fake HA server

`test/support/homeassistant/server.ts`, using the `ws` devDependency (already resolved in the lock at 8.23.4 through `mqtt`; made explicit). It replays fixtures and is scripted per test: auth result, diffs, error frames, delays, closes.

### 14.2 `test/homeassistant.test.ts` (fake server)

1. The token from custody is used in `auth`. It is absent from the log, `physical.health`, errors, the manifest and provenance.
2. `auth_invalid` → connection down with "refused this credential". **No second auth attempt** within 5 s. Health `degraded`.
3. The initial batch gives readings and **no** `state.reported`.
4. A diff gives a reading plus `state.reported` with `at` = HA `lu`, `provenance.protocol = "homeassistant"` and `source = entity id`.
5. `unavailable` → `disconnected` plus `availability.changed`. Back to `on` → `connected`.
6. `r` (removed) → `disconnected`.
7. A diff for an unconfigured entity is ignored (defensive, beyond the `entity_ids` filter).
8. `physical.actuate` sends `target.entity_id` from config and `service_data` = input. A caller cannot name an entity.
9. Success → `status: "sent"`, effect recorded succeeded. The same key returns the stored answer and does not resend (fake counts frames).
10. `service_validation_error` → `physical.NOT_DELIVERED`, and the key is released.
11. `home_assistant_error` → `EFFECT_OUTCOME_UNKNOWN`. The same key gives the same answer and **no second frame**.
12. Close after send → unknown, no resend after reconnect.
13. Not connected → `physical.UNAVAILABLE` or `NOT_DELIVERED`, no frame.
14. Timeout → unknown. A late result is logged and changes nothing.
15. Agent principal refused actuation without `agents: true`; allowed with it; reads always allowed.
16. Permission matrix and `requires`, extended from `contract.test.ts` "authority".
17. Reconnect: resubscribe; changed entities emit one `state.reported`, unchanged emit none; `reconnects` incremented; gap logged.
18. Ping unanswered → disconnect and reconnect.
19. Sensor string state `"21.5"` → `value` 21.5; `"unknown"` → no reading.
20. Light `brightness: null` when off validates against `anyOf`. **[TO VERIFY]** that `@appport/schema` `fromJSONSchema` handles `anyOf` with `null`. If not, use `type` arrays, or drop null readings in the adapter.

### 14.3 `test/config.test.ts` (extend "configuration that is ambiguous, unsafe or unenforceable does not start")

21. A `homeassistant` connection with `clientId`, `pollSeconds`, `submitters` or `ca` is refused, and so is one with no credential.
22. `state` that is not an entity id is refused; `target` whose domain ≠ the entity's domain is refused; `format` other than `"input"` is refused; `effect: "read"` is refused.
23. Two resources on one entity are refused.
24. `input.properties` containing `entity_id`, `area_id` or another target key is refused.
25. Every existing MQTT and HTTP configuration in `test/fixtures` still compiles identically.

### 14.4 `test/homeassistant-snapshot.test.ts` (pure, on fixtures)

26. Only labelled entities; disabled, stateless and registry-less entities are skipped with reasons.
27. A labelled `lock` is never emitted and is reported as skipped.
28. Capabilities follow `supported_features` and `supported_color_modes` (a non-dimmable light has no `brightness_pct`).
29. The selector table produces the expected schemas (golden file). An unknown selector on a required field skips the capability, with a report line.
30. Areas and floors become `space.*` resources; every `location` resolves; output passes `compile()`.
31. A rename (same registry id, new entity id) is reported as renamed, not removed plus added.
32. Output is byte-identical for identical input, and contains no token.
33. `agents` is never set by the snapshot.

### 14.5 Real HA: `test/homeassistant-live.test.ts` and a CI job

- The `ghcr.io/home-assistant/home-assistant:<version>` container with `demo:` configuration.
- Setup through HA's APIs:
  - `POST /api/onboarding/users` creates the owner;
  - admin WS creates the non-admin `appport` user (`config/auth/create`, `config/auth_provider/homeassistant/create`);
  - login flow as `appport`, then `auth/long_lived_access_token`;
  - admin WS creates the label and labels two demo lights and a cover.

Tests:

34. Snapshot → config → provider → `physical.resources.list` shows exactly the labelled entities with areas.
35. Actuate a demo light → `sent` → `state.reported` with `state: "on"` arrives through `physical.events.read`.
36. Sanity check of the boundary claim: the `appport` token is refused `config/entity_registry/update`.
37. `providerConformance` from `@appport/testing` on the HA-configured provider (as `contract.test.ts` does for MQTT).

This runs in a new job `physical-homeassistant` in `.github/workflows/ci.yml`, as a matrix over 2025.1.4 and 2026.12.4 (blocking) and `beta` (`continue-on-error`).

Without Docker, the live tests **fail with a message**. They are excluded only by an explicit `PHYSICAL_SKIP_LIVE_HA=1`, never skipped silently.

---

## 15. Package changes and file structure

```
providers/physical/
  package.json                 version 0.3.0; "bin": { "appport-physical": "./dist/src/cli.js" };
                               devDependencies + "ws": "8.23.4" (test server only); no new runtime dependency
  src/
    config.ts                  + "homeassistant" in protocol enum; compile rules (§5.2)
    hub.ts                     + one adapter branch (§5.3)
    provider.ts                credential and description strings; PHYSICAL_PROVIDER_VERSION 0.3.0
    adapters/homeassistant.ts  NEW  ~300 lines: socket, auth, subscribe_entities state, call_service, ping, backoff
    homeassistant/
      snapshot.ts              NEW  network part: read registries, services, states → config + report
      mapping.ts               NEW  pure: domain table (§8.2, §9), entity → resource, feature filters
      selectors.ts             NEW  pure: selector subset → JSON Schema (§8.3)
      index.ts                 NEW  exports (also "./homeassistant" in package.json "exports")
    cli.ts                     NEW  `appport-physical homeassistant snapshot …` (§6), ~80 lines
  test/
    homeassistant.test.ts, homeassistant-snapshot.test.ts, homeassistant-live.test.ts   NEW
    config.test.ts             cases 21–25 (or in contract.test.ts beside the existing ones)
    fixtures/homeassistant/<version>/*.json                                          NEW (captured)
    support/homeassistant/server.ts, capture.mjs, container.ts                        NEW
  README.md                    "Home Assistant" section: setup, label, snapshot, boundary, current-state stream, http caveat
  examples/home/               OPTIONAL: a host with @appport/mcp over a demo HA, like examples/plant
docs/integrations/PHYSICAL_CONNECTIVITY.md   §7: Home Assistant row, from judgement to implemented
.github/workflows/ci.yml                     + job physical-homeassistant
```

In rkendel1/appport:

- `spec/resources-1.md` "Implementation:" line mentions the Home Assistant adapter. This is documentation only; **no spec change**.

---

## 16. Upstream contribution implications

**Required: none.** Every command used is non-admin and stable since at least 2025.1.

**Optional upstream proposals** to home-assistant/core, each independently useful. Each needs an architecture discussion first, not a cold PR.

1. **MCP resource subscriptions in `mcp_server`** for exposed entities' state.
   - This closes HA's own event gap, and it is a precondition for §2's "MCP as the operation interface" path.
   - It narrows AppPort's HA increment to authority, outcomes and portability. That is acceptable: the ecosystem is better for it.
2. **A client-supplied correlation id on `call_service`**, e.g. an optional `context_id`.
   - This would let any client match an unknown outcome to its later `state_changed`, a general improvement in HA's honesty about outcomes.
   - Lower priority. M6 works without it when the result arrives.

Not proposed: an `appport` entry in `KNOWN_ASSISTANTS`. Labels already give an admin-controlled, non-admin-readable opt-in.

---

## 17. Remaining risks

| Risk | Severity | Mitigation |
|---|---|---|
| The HA token can act on **every** entity. A leaked token is house-wide control. | High | Custody only; local-only user; read-only group for read-only uses; documented plainly. The boundary for agents is the provider, not HA. |
| `sent` is weaker than people expect ("did the light turn on?") | Medium | Typed tool descriptions say so; the state event shows the result; M6 `completed` from context-matched state |
| Lost intermediate state during disconnects | Medium | Said in health, log and README; current-value event on reconnect |
| Snapshot drift (labelled but not configured, or renamed) | Medium | Report and exit code; M5 runtime candidates through `physical.discovery.list` |
| Fixture assumptions (feature masks as integers, `c` shape, names in `get_services`, `anyOf` with null) | Medium | Step 0 capture before code that depends on them |
| A bad token can trigger HA's IP ban | Medium | No retry after `auth_invalid` |
| No custom CA; plain `http` on LAN exposes the token | Medium | `allowInsecure` explicit; README; revisit `ws` (supports `ca`) if users need it |
| Agent rule depends on the host marking agent principals | Medium | README requirement; FeltKit already marks them |
| Typed-name collisions (`light.kitchen_ceiling` vs `light.kitchenceiling` compact to the same name) | Low | **[TO VERIFY]** in `typed.ts`. If not refused, the snapshot emits explicit names. |
| Large homes: 5000-resource config limit; manifest size with typed capabilities | Low | Label selection; typed projection opt-in (existing `select`) |
| `@appport/physical` itself unreleased (0.2.1) | Low | Land before its first release, or as 0.3.0 |
| `provenance.time: "device"` is HA's time | Low | Documented |

---

## 18. Work order

| Milestone | Content | Exit evidence |
|---|---|---|
| M0 | Fixture capture (§14.0) | [TO VERIFY] items settled and fixtures committed |
| M1 | Config, compile, hub branch, adapter, fake server | Tests 1–25 green; existing physical tests unchanged |
| M2 | Mapping, selectors, snapshot, CLI | Tests 26–33 green |
| M3 | Live HA CI job, conformance | Tests 34–37 green on 2025.1.4 and 2026.12.4 |
| M4 | README, PHYSICAL_CONNECTIVITY, spec note; optional `examples/home` | Docs reviewed |
| M5 (later) | `discovery: "label:…"` candidates | `physical.discovery.list` shows drift |
| M6 (later) | `completed` from context-matched state; late results as `invocation.completed` | Verification tests |

M0–M4 total about 1,000–1,300 lines of source plus tests [INFERENCE].

---

## 19. Node-RED: future AppPort consumer node (recommendation only)

**Do it the way Activepieces was done** (`integrations/activepieces`): Node-RED flows *use* AppPort applications. It is not an attempt to make flows into capabilities. The manifests already carry the schemas Node-RED lacks, so there is no schema-authoring problem.

- **Package:** `@appport/node-red`, an npm module with `"node-red": { "nodes": … }` and the keyword `node-red` for the Flow Library. It is built on `@appport/client`, not on raw HTTP.
- **Nodes:**
  - `appport-application` config node: application URL plus token in Node-RED's **credentials store**, never in flow JSON.
  - `appport-call`: capability picker from the manifest, input from `msg.payload` validated against the schema; effect shown; an idempotency key from `msg` or generated. Output ports: `succeeded`, `rejected/failed`, `unknown`.
  - `appport-event`: `appport.events.read@1` with a cursor.
  - `appport-status`: `appport.invocation.status@1`, to check an earlier call without repeating it.
- **Durability caveat to design for:**
  - Node-RED's default context is memory, so a cursor is lost on restart.
  - Store the cursor in a persistent context store when one is configured. Otherwise start from `latest` and **report the gap** (the event-log `gap` flag).
  - Deduplicate by `eventId`.
- **Value:** every AppPort application and device becomes usable in Node-RED, including Home Assistant through this adapter, with outcomes that never invite a blind retry.
- **Precondition:** this plan's M3, so there is a real device-backed AppPort server to test against.
- **Not now:** no spike until reviewed.

---

## 20. M0 results: what the captured frames settled, and the amendments they force

Fixtures are in `providers/physical/test/fixtures/homeassistant/{2025.1.4,2026.12.4}/` (README there). They are real frames from both releases, as the non-admin `appport` user on a long-lived token. Capture script: `test/support/homeassistant/capture.mjs`.

### 20.1 The [TO VERIFY] items

| Item | Result | Evidence |
|---|---|---|
| Feature masks in `get_services` are integers | **Yes, both versions.** `target.entity[].supported_features: [4]`, field `filter.supported_features: [32]`. Attribute filters arrive as lists, e.g. `supported_color_modes`. | `services.json` |
| Shape of `c` (context) | Initial batch: **always a string id**. Diffs: a string when only the id changed, else an **object holding only the changed members** (`{user_id, id}` or `{parent_id, …}`). The adapter must merge. | `subscribe-entities.json`; `messages.py` L218–235 |
| Names in `get_services` | **2025.1.4 yes; 2026.12.4 no** (no `name`/`description` on services or fields). Both versions serve them through `frontend/get_translations` as non-admin, keys `component.<domain>.services.<service>.name`, `.fields.<field>.name`. | `services.json`, `translations-services.json` |
| `@appport/schema` with `anyOf [..., {type: null}]` | **Works**, and so do `type` arrays. Checked against published `@appport/schema@1.2.4`: `null` and `102` pass; `300` and `"x"` fail. | Run in a scratch project |
| Typed-name collisions | **Refused at start**, loudly (`typed.ts` L113–116: invalid name, or "already …"). Derived names strip `_`: `light.bed_light` `turn_on` becomes `physical.light.bedlight.turnon`. | Source |

### 20.2 Facts that correct the plan

1. **A `call_service` success says nothing about whether anything was acted on.** All of these answered `success: true` with a context, in both versions:
   - an entity that does not exist (`errors.unknownEntity`);
   - `light.turn_on` aimed at a **switch** (`errors.crossDomainSwitch`);
   - an `entity_id` inside `service_data` beside `target` (`errors.targetInServiceData`).

   Consequences:
   - The compile rules in §5.2 are safety-critical, not tidiness: target domain equals entity domain, and no target keys in input.
   - `send` must additionally refuse with `NotSent` (not retryable) when the entity is not in the adapter's live state map: never seen, or removed (`r`).
   - Reporting `sent`, never `completed`, is confirmed as the only honest default.
2. **Context correlation works (M6 is feasible).** The `context.id` in each call result equals the `c.id` on the state diff that call caused, in both versions (`call-service-success.json` vs `subscribe-entities.json`). A call that changes nothing (e.g. turning on a light that is on) causes no diff. So correlation can upgrade `sent` to `completed`, but its absence proves nothing. M6 stays after M1–M4, unchanged in scope.
3. **Diff format, precisely.**
   - The frame is `{a?: {id: state}, c?: {id: {"+"?: {...}, "-"?: {a: [attribute keys]}}}, r?: [id]}`.
   - In the initial batch and in `a`, `lu` is **omitted when equal to `lc`**.
   - In a diff, `lc` is sent when the state changed (and then `lu` equals it and is omitted); otherwise `lu` is sent.
   - The adapter's `body.lu` is therefore always `lu ?? lc` of the merged state. §5.1's `timePath: "lu"` stands on that normalisation.
4. **Error codes, as HA actually sends them:**

   | Code observed | Raised by | Adapter |
   |---|---|---|
   | `not_found` | unknown service | `NotSent`, not retryable |
   | `invalid_format` | wrong type, out of range, missing required field, **and** an `input_number` value out of its range (not `service_validation_error`, as the plan assumed) | `NotSent`, not retryable |
   | `service_validation_error` | entity lacks the feature (`does not support action …`) | `NotSent`, not retryable |
   | `home_assistant_error` with message `Unauthorized` | a non-admin calling an admin service | **unknown**, unchanged. The code is the same as a device failure, and messages are not a contract. A valid configuration cannot target an admin service (entity-domain services only), so this does not arise in practice. |
   | `unauthorized` | non-admin WS commands (`config/entity_registry/update`, `homeassistant/expose_entity/list`, non-allowlisted `subscribe_events`) | not reached by the adapter |

   Messages differ between versions: 2025.1.4 says `@ data['brightness_pct']`, 2026.12.4 says `at 'brightness_pct'`. **Nothing may match on messages.**
5. **Field names change between releases.**
   - Light colour temperature is `kelvin` in 2025.1.4 and `color_temp_kelvin` in 2026.12.4.
   - The collapsed section is `advanced_fields` vs `additional_fields`. Fields can be nested in a section (`{collapsed, fields: {...}}`), which the snapshot must flatten.
   - Selectors vary: `color_rgb: null` vs `{}`; `number` has no `step` in 2025.1.4 (read as integer, step 1); `effect` is a `text` vs a `state` selector.

   Amendments:
   - (a) The §9 field allowlist names both spellings.
   - (b) The snapshot reads fields from the live `get_services`, never from a built-in table, and records the HA version in its report.
   - (c) **New in M1: a start check.** After `auth_ok` the adapter reads `get_services` once and compares every configured capability with it: the service exists, and every input property is a known field. A mismatch is logged and stated in `physical.health` `detail` ("configured for fields HA no longer has: …; re-run the snapshot"). The adapter keeps running, and HA refuses such a call with `invalid_format` (`NotSent`). That is safe, but the operator learns of it at start rather than at the first call.
6. **Locations.**
   - Demo devices have no area until assigned; the fixture assigns them.
   - Areas carry `floor_id`. An entity's own `area_id` overrides its device's.
   - **2026.12.4 refuses an area of its own to an entity without a name of its own** (`invalid_info`, `setup.json`). 2025.1.4 accepts it. The snapshot rule (entity area, else device area) is unaffected.
7. **Availability** arrives as an ordinary diff (`s: "unavailable"`, then a later `s: "on"`), recorded in 2026.12.4 only (README). **Removal** is `{"r": [id]}` in both.
8. **Exposure is widely readable.** `options.conversation.should_expose` is present on 66 of 69 (2025.1.4) and 90 of 93 (2026.12.4) registry entries as seen by the non-admin. That confirms the §1.4 correction. Labels stay the selector.
9. **`entity_registry_updated`** reaches a non-admin as `{action, entity_id, changes}`. In 2025.1.4 `changes` holds **old** values (`{"name": null}`); in 2026.12.4 it holds **new** ones (`{"name": "Reading light"}`). M5 must treat the event only as "re-read the registry", never read values from it.
10. **Sensor values are strings** (`"15.6"`, `"100"`). §5.1's numeric `value` is needed.
11. **State can carry credentials.**
    - Camera and image entities expose a rotating `access_token` attribute.
    - Their `entity_picture` holds `?token=…` (`states.json`, both versions; redacted in the fixtures).
    - The hub reads only declared property paths, so these never leave the provider through `physical.*`.
    - The snapshot must still **refuse** to declare a property whose path is `attributes.access_token` or `attributes.entity_picture`.
    - Camera, image and media domains are excluded anyway (§9).
    - Added to M2, with a test.
12. **No `lock` in the demo** of either version. The excluded-domain tests (§14.4, test 27) use `climate`, `valve` or `alarm_control_panel` instead.

### 20.3 Amended scope of M1, in addition to §5

- Diff merge rules (20.2.3), including context merge and `-` attribute removal.
- `NotSent` (not retryable) for an entity absent from live state (20.2.1).
- The `get_services` start check (20.2.5c).
- Error mapping per the table in 20.2.4.
- New tests, beside 1–20:
  - 38: `unknownEntity` → not sent.
  - 39: the start check flags `kelvin` against 2026.12.4 services.
  - 40: replay of both versions' `subscribe-entities.json` produces identical readings.
  - 41: the `lu ?? lc` time.

### 20.4 Amended scope of M2

- Names and descriptions come from `frontend/get_translations`, falling back to `get_services`' own (2025.x), then to a fixed sentence.
- Sections are flattened.
- The allowlist uses both field spellings.
- The report also flags entity ids whose derived typed name would be invalid (a part starting with a digit) or would collide, so the host's `select` can name them.

### 20.5 Still unverified after M0

- A `home_assistant_error` raised by a real device integration (the demo raises none).
- Behaviour of HA's 4096-message close under load.
- The read-only group in the HA UI.
- Availability frames on 2025.1.4.

None blocks M1.

---

## 21. M1 results

**Done.** Physical is now 0.3.0. The suite is **60/60** (the 42 existing tests unchanged, plus 18 new) on Node 26.15.1 with a real Mosquitto. The 18 new tests were also run 3 times in a row with no failure.

### 21.1 What changed

| File | Change |
|---|---|
| `src/config.ts` | `"homeassistant"` protocol. Compile rules: credential required; other protocols' settings and `discovery` refused; `state` is an entity id, exclusive; `target` is an action **of the entity's own domain**; `format: "input"` required; `read` refused; target keys refused in input; resource `availability` and `events` refused. |
| `src/adapters/homeassistant.ts` | New, about 300 lines, implementing `Adapter` on Node's global `WebSocket`. No new runtime dependency. |
| `src/hub.ts` | Adapter selection gains the `homeassistant` branch (an import and one expression); nothing else |
| `src/provider.ts`, `package.json` | 0.3.0; descriptions and credential text name Home Assistant |
| `package.json` devDependencies | `ws` 8.23.4 and `@types/ws` 8.18.2, made explicit (previously transitive through `mqtt`) for the fake server |
| `test/support/homeassistant/server.ts` | Fake HA built from the M0 fixtures: auth, `subscribe_entities`, `call_service`, `get_services`, `ping`; scriptable answers, pushes, drops |
| `test/homeassistant.test.ts` | 18 tests (below) |
| `README.md` | The protocol statement, previously "MQTT 5 and HTTP/JSON … No other protocol", corrected |

### 21.2 Plan tests and where they are

| Plan § | Covered by | Notes |
|---|---|---|
| 14.2 #1 token only in `auth` | "the access token from custody is sent in the auth message and nowhere else" | Checks frames, log, health, state, manifest, call records |
| #2 no retry after `auth_invalid` | "a refused token is not tried again …" | One attempt in 2.5 s; health says why |
| #3, #19, #20, #41 initial readings, string → number, `null` brightness, `lu ?? lc` | "the state at connection becomes readings, not events …", "a change becomes a reading …" | |
| #4 change → `state.reported` with HA time | "a change becomes a reading …" | Includes a `lu`-only diff |
| #5, #6, #19 unavailable / removed / unknown | "unavailable and removed entities …" | |
| #7 unconfigured entity ignored | "what Home Assistant says of an entity that is not configured is ignored" | |
| #17 reconnect, changed entities only, gap said | "after a reconnection …" | |
| #8, #9 target from config, `sent`, same key not resent | "an action targets the configured entity …" | |
| #10 refusals → `NOT_DELIVERED`, key released | "refusals before anything ran …" | All three observed codes |
| #11, #12, #14 error / lost connection / no answer → unknown, never resent | "any other failure …" | |
| #13, #38 unreachable / entity not reported → nothing sent | "nothing is sent while Home Assistant is unreachable …" | |
| #15, #16 agent rule, permissions | "an actuation is open to an agent only where the configuration says so" | The permission matrix itself is the existing protocol-independent test |
| #18 ping | "an unanswered ping drops the connection …" | Adapter alone, with short timings |
| 14.3 #21–24 configuration | "a connection is refused at start …", "a Home Assistant resource that is ambiguous or unsafe does not start" | |
| #25 existing configurations unchanged | the 42 existing tests | |
| #39 start check (`kelvin`) | "at start, capabilities Home Assistant does not offer as configured are said" | Both versions |
| #40 recorded sessions replayed | "each version's recorded session gives the readings Home Assistant ended with" | Both versions |
| 14.5 #37 conformance | "providerConformance on a Home Assistant connection …" | Against the fake; against real HA is M3 |

### 21.3 Deviations from the plan, and why

1. **The start check is logged, not shown in `physical.health`.** Health detail comes from the hub, which reports a connection's detail only while it is down. Showing it while up would mean widening `Sink`, a change to every adapter's interface, for a warning. The log line names each capability and missing field. Revisit only if operators miss it.
2. **`timing` in the adapter options** (`HOME_ASSISTANT_TIMING` defaults) lets the ping test run in milliseconds. The hub never sets it, so production timings are fixed.
3. **Additions the fixtures called for, beyond §5.1:**
   - A refused `subscribe_entities` drops the connection with the reason.
   - An answer arriving after the caller stopped waiting is logged and changes nothing.
   - An entity not yet reported right after (re)connecting is `NotSent` *retryable*; one still unreported after the initial batch is not retryable.
4. **The URL's path is kept** (`https://host/base` gives `wss://host/base/api/websocket`), for a reverse proxy that serves HA under a path.

### 21.4 Not done in M1 (by plan)

- The snapshot (M2), the live HA job (M3) and the docs (M4).
- M5/M6.
- No README section on setup and the security boundary yet. The README points to this plan meanwhile.

---

## 22. M2 results

**Done.** The suite is **72/72**: 60 before, plus 12 snapshot tests. They run on the M0 fixtures of both releases, and through the stand-in for the reading and command-line parts.

### 22.1 What was added

| File | What it is |
|---|---|
| `src/homeassistant/selectors.ts` | Translates selectors to JSON Schema (§8.3): `number` (integer unless `step` is fractional; 2025.1 has no `step`), `boolean`, `select` (single, fixed options), `color_temp` (kelvin, bounded by the **entity's** own range), `color_rgb`. Everything else is a stated skip. |
| `src/homeassistant/snapshot.ts` | `buildSnapshot(data, options)`, pure. It holds the domain table (§9), field allowlists naming both spellings (`kelvin` and `color_temp_kelvin`), target and field feature filters, section flattening, names from translations (falling back to `get_services`, then a fixed sentence), areas and floors as `space.*` resources, and the report. The output is validated by `physical.configuration` and `compile()` before it is returned. |
| `src/homeassistant/read.ts` | `readHomeAssistant`: one non-admin WebSocket connection reads the eight answers the snapshot needs. A refused token is not retried. |
| `src/homeassistant/index.ts` | The `@appport/physical/homeassistant` export |
| `src/cli.ts` | The `appport-physical homeassistant snapshot` binary (§6). The token is taken from `HA_TOKEN` or stdin; `--token` is refused, and so is a `--credential` that is not a custody slot name. Configuration goes to stdout or `--out`, the report to stderr. Exit codes: 0, or 3 when something differs from `--previous`, 1 on failure, 2 for usage. |
| `test/homeassistant-snapshot.test.ts` | 12 tests (below) |
| `test/support/homeassistant/server.ts` | Also answers the snapshot's reads, from the fixtures |
| `package.json` | `exports["./homeassistant"]`, `bin.appport-physical`, keyword `home-assistant` |
| `README.md` | How to run the snapshot |

### 22.2 Evidence (plan §14.4 and §20.4)

| Plan item | Test |
|---|---|
| #26 only labelled entities; disabled, stateless and registry-less entities said | "exactly the labelled entities …", "labelled entities that cannot be offered …" |
| #27 an excluded domain is reported (`climate`, since the demo has no `lock`) | "labelled entities that cannot be offered …" |
| #28 capabilities follow features and colour modes | "capabilities and properties follow what each entity supports" (garage door 3 → open and close only; preset-only fan → no speed; RGBWW light → no colour temperature) |
| #29 selector table; unknown required field skips the capability | "selectors become schemas …", "a required field that cannot be expressed …" |
| #30 areas and floors, locations resolve, `compile()` | "exactly the labelled entities …" (including the entity's own area beating its device's) |
| #31 renames by registry id | "a new snapshot keeps the operator's decisions …" |
| #32 deterministic, no token | "the same answers give the same bytes …", the command test |
| #33 `agents` never set | "the same answers give the same bytes …" |
| §20.4 names from translations; sections; both spellings | "fields keep the name the release gives them …" |
| §20.4 typed names reported | "typed names the host would have refused are reported" |
| §20.2.11 credential-carrying attributes never declared | "the same answers give the same bytes …" (and a refusal in `buildSnapshot`) |
| End to end: read → snapshot → adapter → actuate | "the snapshot, read from Home Assistant, is what the adapter then runs" |

### 22.3 Decisions made in M2 that the plan did not state

1. **A new snapshot keeps the operator's decisions.**
   - Per capability: `agents`, `requires` and `timeoutSeconds`.
   - Per resource: `tenant`, `reportEverySeconds`, `staleAfterSeconds`, `description` and `identifiers`.
   - They are matched by HA registry id, so a decision follows an entity through a rename.
   - Without this, a routine re-snapshot would silently revoke `agents: true`, or reset a tenant.
   - Kept decisions are not reported as changes.
2. **What a new snapshot does not keep: a capability the operator deleted by hand reappears.**
   - It shows in the `changed` list and in `git diff`.
   - A durable way to withhold one capability would need a field in configuration, which is not added without a need.
   - Removing the label is the supported way to withhold an entity.
3. **Sensors.**
   - A sensor with `state_class`, a unit, or a numeric state gets `value` as a number with Home Assistant's unit verbatim (`°C`, not UCUM).
   - An `enum` sensor with `options` gets `state` with that enum.
   - Others get `state` as a string.
4. **Names come from `friendly_name`.** That is Home Assistant's own composition of device and entity name. 2026.12's registry list no longer carries `has_entity_name`, so composing it ourselves would be guesswork.
5. **Language** defaults to English (`--language` to change it).

### 22.4 Not done, and not verified

- **Not run against a real Home Assistant yet.** Only the stand-in replaying real answers has been used. That is M3.
- `manufacturer` and `model` labels: the demo devices have neither, so their presence in output is untested beyond the code path.
- Climate, locks and the other excluded domains stay excluded (§9).

---

## 23. M3 results

**Done.** Results:

- **Against real Home Assistant in Docker:** 8/8 live tests pass on **2025.1.4** and on **2026.12.4**.
- **On the `beta` tag:** 7/8 before the conformance assertion was corrected (below). At the time `beta` pointed at 2026.12.4, so it added no coverage of a newer release.
- **Unit suite:** 73 pass, with the 8 live tests reported as skipped when `PHYSICAL_LIVE_HA` is unset.

### 23.1 What was added

| File | What it is |
|---|---|
| `test/support/homeassistant/container.ts` | Starts `ghcr.io/home-assistant/home-assistant:<version>` with `demo`, sets it up as an operator would (owner; non-admin `appport` with a long-lived token signed in through the login flow; label on demo entities but one light; floor; areas; devices placed; a template outlet whose availability a non-admin can switch), and offers restart, logs and admin and non-admin commands. Removes its container and configuration. |
| `test/homeassistant-live.test.ts` | 8 tests, selected by `PHYSICAL_LIVE_HA=<version>` |
| `.github/workflows/ci.yml` | Job `physical-homeassistant`, a matrix over 2025.1.4 and 2026.12.4 (blocking) and `beta` (`continue-on-error`) |

### 23.2 Live evidence (plan §14.5 and more)

| Test | What it shows against real HA |
|---|---|
| "a non-admin snapshot … has exactly the labelled entities, in their areas" | `readHomeAssistant` as `appport` plus `buildSnapshot`: every labelled entity and no other, no entity left out, a floor and areas (#34) |
| "the provider runs the snapshot …" | Every configured capability is found by the start check (fields match the release). Actions: turn the light on at 40% → `sent` → a `state.reported` with brightness 102 arrives through `physical.events.read`; set the cover to 30 → its position reading reaches 30 (#35) |
| "availability follows Home Assistant's own" | A non-admin switches `input_boolean.bridge_online` off → the outlet is `disconnected` with HA's reason, and actuation is refused `UNAVAILABLE` → back on → `connected` |
| "what Home Assistant refuses is not delivered …" | An operator-widened bound reaches HA, which answers `invalid_format` → `NOT_DELIVERED`; the same key then works |
| "the provider's token cannot do what an administrator can" | `config/entity_registry/update` → `unauthorized`; an admin action refused (#36) |
| "a refused token is tried once …" | HA's own log shows exactly **one** invalid-authentication line in 5 s |
| "providerConformance on the real configuration" | No failures. **It runs `schemas` and `declarations` only** (no `setup` for this provider), so it is declaration-level evidence; the behaviour is the other tests' (#37) |
| "after Home Assistant restarts …" | `docker restart`; the provider reconnects, logs the gap, and an action is `sent` again |

### 23.3 A defect found only against real Home Assistant, and fixed

On the first live run, the restart test failed.

**Cause:**

- **After a restart, Home Assistant accepts WebSocket connections and subscriptions before its integrations have loaded.** Traced frames: `auth_ok`, subscription result, then an initial event of `{"a":{}}`; the entities arrive about 1.5 s later as one `a` event each.
- The adapter had reported the connection up at `auth_ok`, so the hub went on showing each entity's **pre-restart** availability ("connected").
- An actuation in that window was admitted, then refused by the adapter's own guard. Nothing was sent, so no harm was done, but the state shown was not true.

**Fix (adapter only; no hub or contract change):**

- The connection is reported up only once the initial state has arrived (with a timeout that drops the connection if it never does).
- A configured entity absent from it is `answered(false, "Home Assistant does not report it now")`: `disconnected`, and actuation is refused `UNAVAILABLE` before anything reaches the adapter.
- An entity seen for the first time, or again unchanged, is state, not news: `retained`, so no `state.reported`.

**Evidence:**

- A new unit test reproduces it with the stand-in (`loading`, `finishLoading()`): "while Home Assistant starts up, its entities are not there until it reports them …". It **fails against the M1 adapter** (checked by building the previous adapter) and passes with the fix.
- The live restart test passes on both releases.
- One M1 test changed meaning accordingly: an entity HA never reports is now `UNAVAILABLE` at admission, not `NOT_DELIVERED` from the adapter.

This also amends §5.1: `connected()` follows the initial batch, not `auth_ok`.

### 23.4 Deviations from the plan

1. **Without `PHYSICAL_LIVE_HA` the live tests are skipped, visibly with the reason, instead of failing.** Otherwise `npm test` in the existing `physical-provider` job, and on any machine without Docker, would pull Home Assistant images. With the variable set and no Docker, they fail with a message.
2. **`container.ts` repeats the setup of `capture.mjs`** (about 100 lines). The capture script is a plain `.mjs` developer tool run outside the build. Sharing would mean compiling it or loading TypeScript from it. Accepted for now.
3. **The CI job has not run on GitHub.** The workflow triggers on pull requests and pushes to `main` only, and nothing has been pushed there. It ran locally, step for step (build, pull, run) for all three matrix entries. The YAML parses.

### 23.5 Not verified

- The CI job on GitHub's runners (Docker there, image pull time).
- A real `home_assistant_error` from a device integration; the demo raises none.
- Behaviour under HA's 4096-message close.
- Real hardware.

---

## 24. M4 results

**Done:** documentation only, with no code change.

| File | Change |
|---|---|
| `providers/physical/README.md` | A **Home Assistant** section. It covers when to use Home Assistant's own MCP server instead; setup in Home Assistant (non-admin user, local-only, token, label); the snapshot command and library, its exit codes, and what a re-run keeps; hosting (composition, custody, FeltKit); what is offered and excluded; what `sent`, `NOT_DELIVERED`, `UNAVAILABLE` and unknown mean; events as a current-state stream with gaps said; and the boundary (the token is not it; the host must mark agents; no retry after a refused token; `https`; credentials in state). The temporary pointer to this plan is removed. The configuration table names Home Assistant's credential. Limits and Tests gained Home Assistant entries. |
| `docs/integrations/PHYSICAL_CONNECTIVITY.md` | The §5 inventory gains the adapter and the snapshot, with their evidence. §7 states that Home Assistant is implemented, and what it cannot say. |
| rkendel1/appport `spec/resources-1.md` | The "Implementation" line names the three adapters. Documentation only; **no spec change**. |

Not done:

- **`examples/home`** was optional and is not built. The live tests already exercise a host with a snapshot of a real Home Assistant.
- **The Home Assistant UI paths in the README** (Settings → People → Users with Advanced mode; profile → Security for tokens) are written from Home Assistant's documented UI and **were not clicked through here**. The live setup uses the equivalent WebSocket and HTTP APIs.

### 24.1 State of the work

M0–M4 are on branch `claude/kind-rubin-jm58jl` of both repositories. No pull request has been opened, so the `physical-homeassistant` CI job has not run on GitHub.

Later work, per §18:

- **M5:** runtime drift visibility through `physical.discovery.list`.
- **M6:** `completed` from context-matched state.

The Node-RED consumer node (§19) is a recommendation only.
