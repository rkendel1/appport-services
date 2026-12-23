# AppPort for Activepieces

Use the capabilities and events of any application, service or device that speaks
[AppPort](https://www.npmjs.com/package/@appport/protocol) in [Activepieces](https://www.activepieces.com) flows, and offer
them to AI clients through Activepieces' own MCP server.

You connect one application by its URL. The piece reads what it can do and which events it publishes, and shows each
capability with its own fields. There is nothing to update when the application changes.

## Install

In Activepieces' platform settings, open **Pieces**, press **Install piece**, stay on **From npm**, and enter
`@appport/piece-appport`. Activepieces 0.95 and before also ask for its version.

It is one bundled file with no dependencies. It was tested with Activepieces Community Edition 0.95.0 and 0.96.0.

**To see it at work,** `npx @appport/activepieces-demo` starts Activepieces in Docker with a miniature fulfillment center: a
sensor event starts a flow, a policy decides, a person approves, a gate moves, and an AI client that tries to move it
itself is refused. The devices are simulated.

## Connect an application

| Field | |
| --- | --- |
| Application URL | Where `/.well-known/appport` is served |
| Access Token | The token the application gave you. It decides what this connection may do. |
| Webhook Signing Secret | Only for *Event Delivered* |

Give each use its own token with the least it needs. A flow that moves things and an assistant that only looks should be
two connections.

If Activepieces runs with `AP_NETWORK_MODE=STRICT` and the application is on a private address, add that address to
`AP_SSRF_ALLOW_LIST`.

## Steps

| Step | What it does |
| --- | --- |
| **Read From Capability** | Runs a capability that is declared read-only. Others cannot be selected. |
| **Use Capability** | Runs any capability, and reports succeeded, rejected, failed or unknown |
| **Check Outcome** | Asks what happened to an earlier call, without running it again |
| **Find Capabilities and Events** | Lists what the application offers, for a flow or an AI client |
| **New Event** (trigger) | Polls the application's event log from where it left off |
| **Event Delivered** (trigger) | Receives signed webhook deliveries |

- **Something that must not happen twice** needs an **Idempotency Key**: something that identifies the reason, such as the
  id of the event that started the flow. Left empty, every run is a new request.
- **`unknown` means it may have happened.** The piece never repeats a call by itself. Use **Check Outcome** with the
  `requestId` before you do.
- **New Event** needs an application that keeps an event log:
  [`@appport/core`](https://www.npmjs.com/package/@appport/core) 1.16.0 or later.
- **Event Delivered** receives what [`@appport/services`](https://www.npmjs.com/package/@appport/services) sends. Add the
  flow's webhook URL there as an endpoint, with the connection's signing secret.
- Capabilities that stream are not offered.

## Make something to connect to

[`@appport/server`](https://www.npmjs.com/package/@appport/server) serves an application's capabilities and events.
[`@appport/physical`](https://www.npmjs.com/package/@appport/physical) does it for devices behind MQTT or HTTP.

## Licence

Apache-2.0. The bundled file contains MIT-licensed code of others, listed in `THIRD-PARTY-LICENSES`.
