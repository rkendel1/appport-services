# @appport/physical

Devices, equipment, rooms and labelled objects as AppPort resources. An application finds a pump, reads it, hears from
it and asks it to change speed through capabilities; that the pump speaks MQTT, or sits behind an HTTP gateway, is in
the operator's configuration and nowhere else. The contract is
`appport.resources/1`, whose types and codes are in [`@appport/protocol`](https://www.npmjs.com/package/@appport/protocol).

It is an ordinary `appport.provider/2` provider, for FeltKit, AppPort Services or any AppPort host. It is not a device
manager, stores nothing, and holds no application state.

**What it speaks:** MQTT 5, HTTP/JSON, and Home Assistant's WebSocket API, as a user who is not an administrator.
QR codes and NFC tags identify things (`@appport/physical/identity`); they connect nothing. No other protocol is supported.

Home Assistant, with everything it already connects (Zigbee, Z-Wave, Matter, cloud devices), comes in through
[its own section](#home-assistant).

## In a FeltKit application

```ts
export const app = feltkit({
  name: "facility",
  roles: {
    technician: ["physical.read"],
    operator: ["physical.read", "physical.query", "physical.actuate", "pumps.operate"],
    ingest: ["physical.consume", "ingest.run"],
  },
  providers: {
    physical: { module: "@appport/physical", config: plant, credentials: { "connection-1": "plant" } },
  },
});
```

```bash
feltkit credential set plant        # username:password. Production: FELTKIT_CREDENTIAL_PLANT
```

```ts
import { physicalClient } from "@appport/physical/client";

const physical = physicalClient(ctx.integrations.invoke);          // in an action
const { items } = await physical.list({ location: "plant-room" });
const { availability, properties } = await physical.state("pump-1");
const { status } = await physical.actuate("pump-1", "setSpeed", { rpm: 900 }, requestId);
```

[`examples/facility`](examples/facility) is a complete one: labelled assets with maintenance history, a connected pump
and a room. [`examples/rounds`](examples/rounds) is an AppBoundry artifact that uses the facility's pump.

## In AppPort Services

```ts
createServices({ /* … */ integrations: { providers: [
  { definition: physical, tenantId: "acme", config: plant, credentials: { "connection-1": "credential-ref:plant" } },
] } });
await services.integrations.startProviders();
```

AuthBoundry decides each call with `input.resource` and `input.capability`, so a grant can be for one pump's
`setSpeed`. See [operations](../../docs/integrations/OPERATIONS.md).

## On AppBoundry

A guest has no network and cannot run a provider. It declares `requires: [{ name: "physical.actuate", versions: "1" }]`
and its operator binds that to a host that has this provider (`appboundry run --capabilities`). The long-lived
connection stays there; restarting, upgrading or rolling back the guest does not touch it.

## Configuration

It is also the grant of reach. The provider subscribes to, polls and sends to exactly what is named here.

```ts
const plant = {
  connections: {
    plant: { protocol: "mqtt", url: "mqtts://broker.plant.example", credential: "connection-1", clientId: "facility" },
  },
  resources: [
    { id: "plant-room", type: "space.room", name: "Plant room" },
    {
      id: "pump-1", type: "equipment.pump", name: "Feed pump", location: "plant-room", connection: "plant",
      state: "plant/pump-1/telemetry", timePath: "ts", staleAfterSeconds: 30,
      properties: { rpm: { schema: { type: "number" }, unit: "rpm" }, bearingC: { schema: { type: "number" }, path: "bearing.c" } },
      availability: { source: "plant/pump-1/status", online: "online", offline: "offline" },
      events: { "alarm.raised": { source: "plant/pump-1/alarms", idPath: "alarmId", atPath: "ts", data: { type: "object" } } },
      replies: "plant/pump-1/replies",
      capabilities: {
        setSpeed: {
          description: "Set the pump's speed", effect: "actuation", requires: ["pumps.operate"], timeoutSeconds: 5,
          target: "plant/pump-1/commands",
          input: { type: "object", properties: { rpm: { type: "integer", minimum: 0, maximum: 3000 } }, required: ["rpm"], additionalProperties: false },
        },
      },
    },
  ],
};
```

| | |
|---|---|
| `connections.*.credential` | `connection-1` … `connection-4`, mapped to the host's custody. MQTT: `username:password`. HTTP: the whole `Authorization` value. Home Assistant: the access token of a user who is not an administrator, bare |
| `clientId` (MQTT) | names the durable session: one per deployment, and never two running processes |
| `pollSeconds`, `submitters` (HTTP) | how often `state` is read; which principals may push events |
| `discovery` | a topic filter or path where devices announce themselves. They are listed for an operator (`physical.discovery.list`) and become nothing by it |
| `tenant` | the one tenant that may see the resource. Without it, only callers that work in no tenant |
| `staleAfterSeconds`, `reportEverySeconds` | when old readings mean `degraded`; also hand readings over as `state.reported` events, at most this often |
| `effect` | `read`, `advisory` or `actuation` |
| `agents` | whether an AI agent may call it. Off for an actuation unless you turn it on |
| `requires` | permissions beside the provider's own. Under AppPort Services use a grant on `input.resource` instead: a session there holds no permission list, so `requires` refuses everyone |
| `format: "input"` | the device gets the bare input and never answers: `sent` is the most that is known |

Anything ambiguous stops the start: two resources on one topic, a wildcard, an input that allows undeclared fields, a
schema keyword that would not be enforced, an unencrypted address beyond loopback (`allowInsecure` permits one).

## Home Assistant

The adapter connects to Home Assistant's WebSocket API as a user who is **not** an administrator. Home Assistant's
entities then become resources like any other: a light, a cover or a sensor is found, read, heard from and asked to act
through the same `physical.*` capabilities as an MQTT pump.

Home Assistant has an MCP server of its own, and for talking to your house from a chat client that is the simpler
choice. Use this adapter for what that server does not do:

- events to applications and agents;
- authority for each capability and resource, with actuation closed to agents unless you open it;
- outcomes that never invite a blind retry;
- one contract shared with your other devices.

Supported: Home Assistant **2025.1 and later**. It is tested against real 2025.1.4 and 2026.12.4 in Docker. It needs
no add-on, no custom integration and no change to Home Assistant.

### 1. In Home Assistant, once

1. **Create the user.** Settings → People → Users (turn on Advanced mode in your profile to see it). Add a user, for
   example `appport`.
   - Leave **Administrator** off.
   - Turn **Can only log in from the local network** on if the provider runs there.
2. **Create its token.** Sign in as that user, open its profile, go to Security, and create a long-lived access token.
   Keep it for the host's custody (step 3).
3. **Label what may be reached.** Create a label, for example *AppPort*, and put it on each entity an application or
   agent may see. Only an administrator can label, so this decision stays with the house's owner.
   - Nothing unlabelled is ever configured.
   - Entities without a unique id cannot carry labels, and so cannot be selected.

### 2. Write the configuration

```bash
HA_TOKEN=… npx appport-physical homeassistant snapshot --url https://ha.example:8123 --label AppPort \
  --connection home --credential connection-1 --previous physical.home.json --out physical.home.json
```

**What the command does:**

- It reads Home Assistant as that user and writes configuration for the labelled entities. It places them in their
  areas and floors (as `space.area` and `space.floor` resources).
- It gives each entity the capabilities its features allow, with input schemas from Home Assistant's own description
  of each action.
- The report goes to stderr. It lists what was added, removed, renamed or changed since `--previous`, and what was
  left out and why.

**How to run it:**

- The token is read from `HA_TOKEN`, or from stdin. It is never taken as an argument, because other users of the
  machine could see it. `--credential` names the custody slot the host will hold it in.
- Exit codes:
  - `0` written (with `--previous`, nothing differs);
  - `3` written and something differs, which suits a scheduled drift check;
  - `1` failed;
  - `2` usage.
- Add `--allow-insecure` for a plain `http://` address that is not loopback.
- Add `--language` to change the language Home Assistant uses for names and descriptions.

Then **review the file and commit it.** The committed file is the grant: the provider subscribes to and acts on exactly
what it names. In review:

- **Set `agents: true`** on each actuation an AI agent may perform. The snapshot never does, and without it agents are
  refused.
- Add `requires` for permissions beyond `physical.actuate` (for example `home.lights.operate`), or a `tenant`.

Re-run the snapshot after you change labels, add devices or upgrade Home Assistant. Each release can rename an
action's fields, and the provider says at start when the configuration no longer matches.

**What a re-run keeps and replaces:**

- It keeps your decisions: `agents`, `requires`, `timeoutSeconds`, `tenant`, `reportEverySeconds`, `staleAfterSeconds`,
  `description` and `identifiers`. They follow an entity through a rename.
- It does not keep a capability you deleted by hand: that one comes back, and shows in the report and the diff.
- To withhold an entity, remove its label.

The same is available as a library:

```ts
import { buildSnapshot, readHomeAssistant } from "@appport/physical/homeassistant";

const { config, report } = buildSnapshot(await readHomeAssistant({ url, token }), { url, label: "AppPort", connection: "home", credential: "connection-1" });
```

### 3. Host it

The file is ordinary physical configuration. Load it beside any other, and give the host the token as the
connection's credential. The bare token, not `Bearer …`.

```ts
import home from "./physical.home.json" with { type: "json" };

export const config = { connections: { ...plant.connections, ...home.connections }, resources: [...plant.resources, ...home.resources] };
```

Under FeltKit, name the custody slot in the provider (`credentials: { "connection-1": "home" }`), then:

```bash
feltkit credential set home          # paste the token. Production: FELTKIT_CREDENTIAL_HOME
```

### What is offered

| Home Assistant | Resource `type` | Capabilities (`target`) | Properties |
|---|---|---|---|
| `light` | `device.light` | `turn_on` (`brightness_pct`, colour temperature, `rgb_color`, `transition`, as the light supports), `turn_off` | `state`, `brightness`, `colorTempKelvin` |
| `switch` | `device.switch[.<class>]` | `turn_on`, `turn_off` | `state` |
| `fan` | `device.fan` | `turn_on`, `turn_off`, `set_percentage` (if it has speeds) | `state`, `percentage` |
| `cover` | `device.cover[.<class>]` | `open_cover`, `close_cover`, `stop_cover`, `set_cover_position`, as it supports | `state`, `position` |
| `sensor` | `sensor.<class>` | — | `value` (a number, with Home Assistant's unit) or `state` |
| `binary_sensor` | `sensor.binary[.<class>]` | — | `state` |

Every capability is an `actuation`.

**Not offered, even when labelled** (the report says so for each):

- locks, alarm panels, sirens and valves;
- water heaters and climate;
- cameras and media players;
- scripts, automations, scenes and buttons, because what one does cannot be told from its description.

Configuration refuses a capability that names an action of another domain, or an input that could choose the target
(`entity_id`, `area_id` and the like). Home Assistant answers success to both and does nothing, or acts on what the
caller named.

### What a result means

- `sent`: Home Assistant handled the action.
  - It is **not** a confirmation that the device did it: Home Assistant answers success even for an entity that does
    not exist.
  - Watch the resource's `state.reported` events, or its state, for the effect.
- `physical.NOT_DELIVERED`: Home Assistant refused before running anything (`not_found`, `invalid_format`,
  `service_validation_error`). The same idempotency key may try again.
- `physical.UNAVAILABLE`: nothing was sent. Home Assistant cannot be reached, it reports the entity unavailable, or it
  does not report the entity at all, as it does not for a second or two while it starts.
- **Unknown** (`EFFECT_OUTCOME_UNKNOWN`): any other failure, a lost connection after sending, or no answer within the
  capability's `timeoutSeconds`.
  - The action may have run, and it is **never sent again**, under any key.
  - Home Assistant has no idempotency of its own and cannot be told which call a command is. A repeat with a new key is
    a new act.

### Events

- **State arrives as Home Assistant pushes it.** Readings change at once; a `state.reported` event is offered at most
  every `reportEverySeconds`, with Home Assistant's own time.
- **Availability** follows Home Assistant's own (`availability.changed`).
- **This is a stream of current state, not a history.**
  - Home Assistant replays nothing to a client that was disconnected.
  - After a reconnection, an entity that changed meanwhile is reported once with its current value. The log says
    `gap from … to …`, and `physical.health` counts reconnections.
  - The path between is in Home Assistant's own history.

### The boundary

- **The token is not the boundary for agents.** A user who is not an administrator can still act on every entity in
  Home Assistant. What an agent can reach is decided by three things:
  - the committed configuration;
  - the host's permissions;
  - `agents`.

  Keep the token in the host's custody only. It never appears in the provider's logs, health, state, events or
  errors. For a read-only use, configure no capabilities.
- **The agent rule relies on the host marking agent principals** (`attributes.agent: true`, or FeltKit's agent type).
  FeltKit does. A host that does not voids the rule.
- **A refused token is not tried again until the provider restarts.** Home Assistant counts each refused login toward
  banning the address.
- **Use `https://`.** Over plain `http://` on a LAN (`allowInsecure`) the token crosses the network in the clear.
  - A custom certificate authority cannot be configured for this adapter (no `ca`).
  - Use a publicly trusted certificate, or `NODE_EXTRA_CA_CERTS`.
- **Credentials in state are never configured.** Home Assistant puts some in entity state (a camera's
  `access_token`, `?token=` in an `entity_picture`); the snapshot never declares such attributes.

## Capabilities

| | Permission |
|---|---|
| `physical.resources.list`, `.get`, `.state`, `.resolve` | `physical.read` |
| `physical.query`: a `read` capability | `physical.query` |
| `physical.advise`: an `advisory` one | `physical.advise` |
| `physical.actuate`: an `actuation` | `physical.actuate` |
| `physical.events.read` | `physical.consume` |
| `physical.events.submit` | `physical.submit`, and to be a `submitters` of the connection |
| `physical.discovery.list`, `physical.health` | `physical.monitor` |

A host publishes these on its own surfaces (FeltKit: `/appport`, `/mcp`), so whoever holds `physical.actuate` can use it
without going through your functions. It is authorized and recorded there too, but your own record of who asked is not
made. Grant it to those who may.

## Typed operations

`physical.actuate` takes a resource, a capability and an `input` of anything, because one contract serves every plant.
Whatever knows only the manifest (a form builder, a workflow editor, an AI client's tool list) then sees an untyped
`input`. `@appport/physical/typed` gives the resources you choose operations and events of their own:

```ts
import { publishPhysicalEvents, typedPhysical } from "@appport/physical/typed";

const { provider, events, toEvent } = typedPhysical(plant, { select: ({ resource }) => resource === "pump-1" });
const instance = await provider.start({ /* … as `physical` */ });
const application = createApplication({ events, eventLog, capabilities: instantiateProvider(provider, instance, { /* … */ }) /* … */ });
```

The manifest now has `physical.pump1.setspeed` with the pump's own input and output schema, description, effect
(`observation` or `consequential`; `integration.effects` says which of `physical.read`, `.advisory`, `.actuation`) and
permissions. It is the same call with the resource and capability already decided: the permission of `physical.query`,
`.advise` or `.actuate`, whatever the capability `requires`, the `agents` rule, the idempotency key and the outcomes are
unchanged, and the same key under either name is one act.

`events` declares `physical.pump1.alarm.raised` with the event's own schema, and the built-in four for all resources.
`publishPhysicalEvents({ read, emit, toEvent, signal })` moves the provider's events to them: it is the application's one
consumer of `physical.events.read`, and confirms an event only after `emit` resolved. On an application with an
`eventLog` (`@appport/core` 1.16) any number of others then read them, each with its own cursor, under the device's own
event id.

- Choose. A manifest is public and the same for everyone, so a tenant's resources are left out, and choosing one is
  refused; a plant with thousands of resources keeps using `physical.actuate`.
- A name is derived from the ids (`station-1.gate` `moveTo` is `physical.station1.gate.moveto`), or returned by `select`.
  One that is taken or not an AppPort name stops the start.

## Asking a device to act

A confirming device gets `{ id, capability, input, at, expiresAt }` and answers `{ id, status, output?, error? }`, with
`accepted`, `completed`, `failed` or `rejected`. Its side of the agreement is two rules:

1. **Act once for an `id`.** MQTT may deliver twice.
2. **Ignore a command past `expiresAt`.** It needs a clock. A device without one uses `format: "input"`.

| You get | It means |
|---|---|
| `completed` | the device says it did |
| `failed` (a result) | the device says it tried and did not succeed. Something may have moved |
| `accepted`, `sent` | not known yet; or never will be |
| an error | nothing was attempted |
| an unknown outcome | sent, and no answer in time. **Not a failure to retry** |

Store your request with `invocationId(...)` from `@appport/physical/invocation` before asking. A late answer arrives as an
`invocation.completed` or `invocation.failed` event that names it. `examples/facility/feltkit/operations.ts` is the whole
pattern, with who asked, who agreed, and what was seen to come of it.

## Taking events

`physical.events.read` returns events and a `cursor`. Store both in one transaction, then pass the cursor back: that is
what confirms them. Until then the broker keeps them, across a restart of your application too
(`sessionExpirySeconds`, a day unless set). Delivery is at least once; store an event under its `id`.
`examples/facility/feltkit/observe.ts` is the whole pattern, with what to read again after a gap.

One consumer per tenant, or one for all: a caller that works in no tenant takes every tenant's events, each marked with
its tenant. Give `physical.consume` in no tenant only to the application itself.

## Labels

```ts
import { newTagToken, parseIdentifier, tagUrl } from "@appport/physical/identity";
```

A label is a random token in a URL of yours. It names nothing, and whoever scans it is authorized as anyone else.
`parseIdentifier` reads such a URL, `nfc:<serial>`, and GS1 codes into one key to look up. Which asset a label is on is
your application's record. A label can be copied and an NFC serial number can be cloned: neither proves that someone
is there.

## What it logs

Connection up and down, availability changes, refusals, and messages it could not use, by connection, resource and
invocation id. Never a credential, and never the content of a message.

## Limits

- MQTT 5 brokers only. No client certificates, no shared subscriptions.
- State, availability and the results of recent invocations are in memory. After a restart they are what devices say
  next; what your application stored is not affected.
- An event without a device-given id (`idPath`) can be stored twice after a crash. Events the provider makes itself, and
  those of MQTT QoS 0, are lost if the process stops before you take them; those over the bound are counted in `dropped`.
- One process per `clientId`: this does not run on several instances at once.
- Rotating a credential needs a restart.
- Home Assistant: the domains in [What is offered](#what-is-offered) only.
  - No resource-declared events, `read` capabilities or responses from actions.
  - Entities only reach the configuration through the snapshot and a label.
  - The start check is logged, not shown in `physical.health`.

## Tests

```bash
npm ci && npm test        # needs mosquitto: apt-get install mosquitto, or brew install mosquitto
```

A real Mosquitto broker with accounts, access rules and TLS, a device with an MQTT client of its own, and an HTTP gateway
simulator. No physical hardware has been tested.

**Home Assistant:**

- `npm test` runs the adapter and the snapshot against a stand-in that replays what real Home Assistant 2025.1.4 and
  2026.12.4 sent (`test/fixtures/homeassistant`, recorded by `test/support/homeassistant/capture.mjs`).
- Against a real one in Docker:

  ```bash
  npm run build && PHYSICAL_LIVE_HA=2026.12.4 node --test dist/test/homeassistant-live.test.js
  ```

  Without `PHYSICAL_LIVE_HA` those tests are reported as skipped.
