# @appport/physical

Devices, equipment, rooms and labelled objects as AppPort resources. An application finds a pump, reads it, hears from
it and asks it to change speed through capabilities; that the pump speaks MQTT, or sits behind an HTTP gateway, is in
the operator's configuration and nowhere else. The contract is
`appport.resources/1`, whose types and codes are in [`@appport/protocol`](https://www.npmjs.com/package/@appport/protocol).

It is an ordinary `appport.provider/2` provider, for FeltKit, AppPort Services or any AppPort host. It is not a device
manager, stores nothing, and holds no application state.

**What it speaks:** MQTT 5, HTTP/JSON, and Home Assistant's WebSocket API, as a user who is not an administrator.
QR codes and NFC tags identify things (`@appport/physical/identity`); they connect nothing. No other protocol is supported.

The Home Assistant adapter is new in 0.3.0. Its connection takes `protocol: "homeassistant"`, the base URL, and a
credential holding the user's access token. Each resource names its entity in `state` (e.g. `light.kitchen`), and
each capability names an action of that entity's domain in `target` (e.g. `light.turn_on`) with `format: "input"`.
Home Assistant confirms that it handled an action, not that the device did it, so a success is `sent`.

You don't write that configuration by hand. Put a label on the entities in Home Assistant, then run:

```bash
HA_TOKEN=… npx appport-physical homeassistant snapshot --url https://ha.example:8123 --label AppPort \
  --connection home --credential connection-1 --previous physical.home.json --out physical.home.json
```

It writes the configuration for review and commit, and reports what it left out and why. No actuation is open to AI
agents until you set `agents: true` on it, and a later snapshot keeps that decision. Setup and the security boundary
are described in [the plan](../../docs/integrations/HOME_ASSISTANT_ADAPTER_PLAN.md) until this README covers them.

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
| `connections.*.credential` | `connection-1` … `connection-4`, mapped to the host's custody. MQTT: `username:password`. HTTP: the whole `Authorization` value |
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

## Tests

```bash
npm ci && npm test        # needs mosquitto: apt-get install mosquitto, or brew install mosquitto
```

A real Mosquitto broker with accounts, access rules and TLS, a device with an MQTT client of its own, and an HTTP gateway
simulator. No physical hardware has been tested.
