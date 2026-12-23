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

The application's code is the same whatever the last arrow is. `examples/facility` runs its connected-equipment code over both protocols; one
file of operator configuration differs.

## 5. Inventory

"Tested" is an automated test against a real broker or a simulator. **No physical hardware has been used.**

| | State | Evidence (`providers/physical`) |
|---|---|---|
| Resource registration, listing, stable identity, tenants | tested | `test/contract.test.ts` |
| MQTT 5: readings, events, commands, late answers, reconnect, TLS, refusals | tested, real Mosquitto | `test/mqtt.test.ts` |
| HTTP: polling, commands, gateway-pushed events | tested, simulator | `test/http.test.ts` |
| QR and NFC identifiers | tested; a QR image is generated and decoded | `test/identity.test.ts`, `examples/facility/tests/asset.test.mjs` |
| NFC reading by a phone | not tested: identifiers only, no reader code | — |
| GS1 codes | parsing tested | `test/identity.test.ts` |
| Hosting in AppPort Services with custody and a per-resource grant | tested, with a test authority standing in for AuthBoundry's service | `tests/physical-host.test.ts` of this repository |
| FeltKit: asset, connected equipment, room | demonstrated end to end, FeltKit 0.6.13 as its own process, killed and restarted | `examples/facility/tests` |
| AppBoundry guest using a pump | demonstrated end to end on `@appport/appboundry` 1.18.0, development mode, over loopback HTTP | `examples/facility/tests/appboundry.test.mjs` |
| AppBoundry in production mode, companions, upgrade and rollback of the guest | not run here. A guest holds nothing of the device, and AppBoundry's own suites cover them | — |
| Agents: allowed to look, refused to act | demonstrated with a FeltKit agent session | `equipment.test.mjs` |
| Org EVE itself using a resource | not done: it needs a deployment that configures the provider and grants its agent `physical.read` | — |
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
