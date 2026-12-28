# Physical resources as integrations: assessment and state

Status: **assessment, decision and state of the implementation**, December 2026. Contract: `spec/resources-1.md` in rkendel1/appport.
Implementation: `providers/physical`. Unreleased.

Inspected at: appport `c59404e`, appport-services `d856c02`, feltkit `937ab18`, appboundry `9beb897`, authboundry `0b820fc`,
flow_db `d42b4fc`, org-agent `ff06ed4`.

## 1. Conclusion

AppPort already had almost everything. A device is a provider's problem, and `appport.provider/2` is a provider contract with
authorization, idempotency, effects, unknown outcomes and start-time credentials. What was missing was a vocabulary for physical things,
a provider that speaks their protocols, and one kind of provider that AppPort Services could not host. Nothing in `@appport/core`, FeltKit,
AppBoundry, AuthBoundry, FeltDB or Org EVE had to change.

## 2. What existed

| Needed | Where it already is | Used as |
|---|---|---|
| Capability declaration, manifest, discovery | appport `packages/core/src/provider-contract.ts`, `providers.ts` | is |
| Read / state-changing distinction | capability `effect`: `observation`, `consequential` | is, with a finer one inside the resource (§3) |
| Sent, failed and unknown told apart | `effect.begin()`, `effectFailed`, `outcomeUnknown`, `verify` | is |
| No duplicate acts | `idempotency: { required: true }` and the host's durable call records | is |
| Device credentials out of reach | start-time `credentials`, from the host's custody | is |
| A process that holds a connection | a provider's `start` / `health` / `close` | is |
| Proof that a provider keeps the contract | appport `packages/testing/src/provider-conformance.ts` | is |
| Hosting, roles, tenants, agents as principals | FeltKit `providers` (`packages/sdk/src/runtime/providers.ts`) | is |
| A loop that keeps running with the application | FeltKit components (`docs/COMPONENTS.md`) | is, to take events |
| Durable application state | FeltDB collections and transactions | is |
| Decision and evidence per call in Services | AuthBoundry through `ServiceGateway` | is |
| An app without network reaching a capability | AppBoundry `capabilities@1` (`docs/artifact-runtime.md`) | is |

## 3. What was added

**Contract** (`appport.resources/1`, rkendel1/appport): documents for a resource, its state, an event, an invocation result and the
messages of a confirming device; the names of the capabilities that carry them; and the rules. No wire change, no change to a package.

Read, advise and actuate are three capabilities instead of an attribute of one, because authorization decides on capabilities. A new `effect`
value in core would have meant a protocol change for one consumer.

**AppPort Services**: hosted providers. The host only accepted providers with `connections` (a person or the application connects an account, and each
call runs on one). A broker connection is not that: it is one, long-lived and the operator's. A provider without `connections` is now started once
from configuration and custody, by an authorized service principal, and appears in the same registry and catalog. There is no second one for
devices.

**`@appport/physical`**: one provider, two adapters (MQTT 5, HTTP/JSON), and identifiers for QR, NFC and GS1.

### Considered and not done

| | Why not |
|---|---|
| A package or product per protocol | The part that is hard (identity, tenancy, availability, at-least-once events, unknown outcomes) is the same for all, and an adapter is about 200 lines |
| `connections` with a custom strategy for brokers | It gives a credential per call. A subscription lives between calls |
| Dynamic registration of devices | A second authority on what may be reached. Configuration is the grant; discovery lists candidates |
| Storing readings in the provider | The application's data. It is offered as events the application stores |
| MQTT.js in the provider | It acknowledges on receipt. An event must be acknowledged when the application has stored it, so the session is on `mqtt-packet` |
| Running the provider in AppBoundry | Protocols are not AppBoundry's, and a guest has no network. Guests reach a host that has it |

## 4. Roads for an application

```
FeltKit app ── ctx.integrations ──► @appport/physical ── MQTT / HTTP ──► device or gateway
Services app ── services.invoke ──► AuthBoundry ──► @appport/physical ──► …
AppBoundry guest ── ctx.capabilities ──► host binding ── AppPort ──► either of the above
```

The application's code is the same whatever the last arrow is. `examples/facility` runs unchanged over both protocols and on both hosts; one
file of operator configuration differs. What it does with this is §8.

## 5. Inventory

"Tested" is an automated test against a real broker or a simulator. **No physical hardware has been used.**

| | State | Evidence (`providers/physical`) |
|---|---|---|
| Resource registration, listing, stable identity, tenants | tested | `test/contract.test.ts` |
| MQTT 5: readings, events, commands, late answers, reconnect, TLS, refusals | tested, real Mosquitto | `test/mqtt.test.ts` |
| HTTP: polling, commands, gateway-pushed events | tested, simulator | `test/http.test.ts` |
| Home Assistant: state, availability, actions, refusals, unknown outcomes, reconnection, a refused token tried once | tested against real Home Assistant 2025.1.4 and 2026.12.4 in Docker, and against a stand-in replaying their recorded frames | `test/homeassistant-live.test.ts`, `test/homeassistant.test.ts` |
| Home Assistant snapshot: labelled entities to configuration, the operator's decisions kept | tested on recorded answers, and against real Home Assistant | `test/homeassistant-snapshot.test.ts`, `test/homeassistant-live.test.ts` |
| QR and NFC identifiers | tested; a QR image is generated and decoded | `test/identity.test.ts`, `examples/facility/tests/assets.test.mjs` |
| NFC reading by a phone | not tested: identifiers only, no reader code | — |
| GS1 codes | parsing tested | `test/identity.test.ts` |
| Hosting in AppPort Services with custody and a per-resource grant | tested, with a test authority standing in for AuthBoundry's service | `tests/physical-host.test.ts` of this repository |
| FeltKit: assets, equipment, rooms | demonstrated end to end, FeltKit 0.6.13 as its own process, killed and restarted | `examples/facility/tests` |
| AppBoundry in its production environment | demonstrated, §8 | `examples/facility/tests/production.test.mjs` |
| Upgrade and rollback of the guest | not run here. A guest holds nothing of the device, and AppBoundry's own suites cover them | — |
| Org EVE using a resource through an application | demonstrated, §8 | org-agent `scripts/facility-live.mts` |
| Several instances of one application on one broker | not supported | README, Limits |

## 6. Known gaps in what this builds on

1. **Unknown outcomes lose their details.** Core rewraps `outcomeUnknown(message, details)` and only a call id survives, so an application
   computes the `invocationId` itself. Passing `details` through would be a small change in `providers.ts`.
2. **A Services session has no permission list**, so `requires` on a resource capability refuses everyone there. A grant on `input.resource` does the
   same job.
3. **A provider's error keeps its code under FeltKit and becomes `PROVIDER_ERROR` with a `reason` under Services.**
4. **A FeltKit provider's capabilities are published on `/appport` and `/mcp`** to whoever holds the permission, with no way to keep one for
   the application's own code.

## 7. Other protocols

**Home Assistant is implemented** (0.3.0, adapter `homeassistant`):

- It is a WebSocket client as a non-admin user, plus a snapshot that writes configuration from labelled entities.
- That brings in what Home Assistant already connects, Zigbee, Z-Wave and Matter among them, without an adapter per
  protocol.
- What it cannot say:
  - Home Assistant confirms that it handled an action, not that the device did it, so `sent` is the most that is
    known.
  - It replays nothing after a disconnection.
- See the README and `docs/integrations/HOME_ASSISTANT_ADAPTER_PLAN.md` (§20–§23 for what was observed and tested).

Nothing below is implemented or tested. It is a judgement of fit, to be checked against each project's own documentation before work starts.

| Protocol | Fit with the contract | Way in | What is hard |
|---|---|---|---|
| Zigbee, Z-Wave | good | No adapter: their usual bridges publish to an MQTT broker. Configuration, with `format: "input"` | Commands are not correlated, so `sent` is the most that is known. Worth a tested example with real hardware |
| OPC UA | very good: nodes, subscriptions, methods with results | A new adapter | Certificates in custody; mapping node ids; a session that must be kept |
| Modbus TCP | fair | A small adapter that polls registers | No authentication and no message ids: a closed network, `sent` at most, and register maps in configuration |
| Matter | good: clusters map to capabilities | An adapter over an existing controller library | Commissioning makes the application a controller with durable fabric keys, which is a custody question first; local network only |
| Bluetooth LE | fair | A gateway near the device that speaks MQTT, or a phone application | The radio is where the device is, and not where the server is |
| CAN | poor as a direct one | A gateway | It is a bus inside a machine, without identity or authority. Writing to it from an application is a safety question before a protocol one |

Order: a Zigbee or Z-Wave example on real hardware (it tests the claim that no code is needed), then OPC UA, then Modbus TCP. An adapter
implements `src/adapters/adapter.ts` (`start`, `send`, `close`, and what it hears given to a sink), and changes no application.

## 8. Operating a facility: durable state, EVE and authorized execution

`examples/facility` (an application), `examples/plant` (the host with the devices) and org-agent's `scripts/facility-live.mts` (Org EVE
between a person and the application). Nothing was added to the contract, to AppPort or to AppPort Services for it: the vocabulary of §3 was
enough. What was missing was an application that does all of it.

### Who holds what

| | Holds | Does not hold |
|---|---|---|
| The device | what is so | |
| The plant host: AppPort Services, `@appport/physical` | the connection, its credential, its own record of each invocation | the facility's history or wishes |
| AuthBoundry, in the plant | which application may move which device, and each decision | |
| The facility's FeltDB | assets and what they are known by; each observation; what is desired; each operation, step by step; issues, maintenance, interpretations; how far events were taken | a broker address or credential |
| AppBoundry | the guest, its people's sessions, the bindings its operator wrote | anything of a protocol |
| Org EVE | who asked it, its grant for each capability, its record of each invocation | a role that can approve anything in the facility |

Observed, desired and interpreted are three collections and are shown apart. No field joins them into a status.

### Observations

Events are stored with their cursor in one transaction, and the cursor is only then given back. So:

- Delivery is **at least once**, and an event with a known id is kept once. This is not exactly-once delivery: an event without an id of the
  device's own can be stored twice (README, Limits).
- `at` is when it was so, by the clock `provenance.time` names; `receivedAt` is when the plant heard it, `recordedAt` when it was stored. An older
  one arriving late is kept, marked `late`, and does not replace what is newer.
- After a gap the application reads the state again and marks what it learns `reconciled`. It does not invent what it missed; events the plant had
  to drop are counted and shown.
- A reading is `current`, `stale` or `unknown`. Unknown means the plant cannot be heard, or cannot hear the device; the last values are shown with
  that beside them.

### Operations

`pending_approval → dispatched → acknowledged → executed → verified`, or `refused`, `failed`, `not_achieved`, `unknown`, `rejected`, `expired`.

- It is written as `dispatched` before anything is sent. A crash there ends as `unknown`, and is never sent again by itself.
- `executed` is the device's word. `verified` needs a reading taken after the command that shows what was asked for.
- An `unknown` one blocks the next of its kind until a person says they know that.
- **What verification is worth:** the reading comes from the same device that was commanded. It is a different message by another way, not a
  second instrument. A pump whose sensor lies is not found out.

### Authority, in the order it is asked

1. Org EVE: is this capability authorized for this connection, for this person? Confirmed to the facility per invocation, with a digest of the input.
2. The facility: may this person read, or ask, here through EVE? (`feltkit/eve.ts`)
3. AppBoundry's host: the role of `component:eve` has no `operations.perform`. Its own credential is refused there.
4. A person of the facility approves. A service or agent is refused even with the role.
5. The host's binding: does this application have a grant for `physical.actuate`?
6. The plant's AuthBoundry: may this application do this to this device, now? A person's approval does not change its answer.

### Evidence

Real: Mosquitto, the published `@appport/appboundry` 1.18.0 in its production environment, FeltDB files, `@authboundry/local`, AppPort Services, Org
EVE as built from its repository. Simulated: the pumps and the HTTP gateway. **No physical hardware has been used.** All of it ran on one machine;
nothing was deployed to an environment others use.

| | Evidence |
|---|---|
| One application, MQTT and HTTP, FeltKit and AppBoundry | `operations.test.mjs`, the four combinations |
| Device cut off mid-operation, and back with another state | `recovery.test.mjs` |
| Broker stopped and started; plant host stopped and started | the same |
| Application killed repeatedly; killed after storing and before confirming; killed after sending and before hearing | the same |
| Events lost, repeated, out of order | the same |
| Timeout after sending; a device that says yes and does not; a device that does and never says | the same |
| Authority taken back while an operation waits | the same, and `eve.test.mjs` |
| Assets, relations, QR and NFC, a replaced controller, retirement | `assets.test.mjs`, both hosts |
| Two applications on one pump, each with its own grants | `rounds.test.mjs` |
| Production: two tenants on one plant, TLS, sessions issued by an operator, SIGKILL, no credential in state or output, a guest that imports nothing | `production.test.mjs` |
| EVE's own credential refused at each way to have something done | `eve.test.mjs` |
| The whole loop with Org EVE: alarm, interpretation, request, refusals, approval, one command, verification, EVE's account of it | `facility-live.mts`, with a scripted model and with a real one: org-agent `docs/facility-evidence/` |

### Limits

- **Components on AppBoundry need `appboundry-companion`, which is not published.** The runs with Org EVE used one built from AppBoundry's
  repository. Without it the application runs, and EVE is not connected.
- `@appport/physical`, and AppPort Services with hosted providers, are not published either. The examples use them from this repository.
- FeltKit 0.6.13 has no `ctx.capabilities` in an action on its own runtime, though an artifact has. `feltkit/plant.ts` goes round it, and can go
  once a FeltKit release has it. Importing `defineComponent` also makes an AppBoundry component unloadable there; `eve/connector.ts` does without.
- The host records every capability call, reads included, and nothing trims that record yet: about one entry per read of events.
- The observation job runs as the service that started it. If that service's access is taken away, observing stops, and the overview says so.
- Observations and operations are kept without end. A retention rule is the facility's to decide.
- Order between devices is by their clocks. A device whose clock is wrong is believed; one without a clock gets the time it was heard.
