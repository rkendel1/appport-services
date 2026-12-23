# AppPort for Activepieces

Use the capabilities and events of any application, service or device that speaks [AppPort](https://www.npmjs.com/package/@appport/protocol)
in Activepieces flows, and offer them to AI clients through Activepieces' own MCP server.

![A capability of a physical gate, in the Activepieces editor](demo/docs/editor.png)

You connect one application by its URL. The piece reads what it can do and which events it publishes, and shows each
capability with its own fields. There is no catalog in the piece and nothing to update when an application changes.

| Step | What it does |
| --- | --- |
| **Read From Capability** | Runs a capability that is declared read-only. Others cannot be selected. |
| **Use Capability** | Runs any capability, and reports succeeded, rejected, failed or unknown |
| **Check Outcome** | Asks what happened to an earlier call, without running it again |
| **Find Capabilities and Events** | Lists what the application offers, for a flow or an AI client |
| **New Event** (trigger) | Polls the application's event log from where it left off |
| **Event Delivered** (trigger) | Receives signed webhook deliveries |

## See it

```bash
npx @appport/activepieces-demo
```

Activepieces' released image, an order database and [a small fulfillment center](demo/README.md), on your machine, with
Docker. The devices are simulated. No language model is needed.

## Contents

| Path | |
| --- | --- |
| [`piece/`](piece) | The piece, laid out as Activepieces lays out its own |
| [`npm/`](npm) | Makes `@appport/piece-appport` of it, the package that people install |
| [`contract/`](contract) | That package against real AppPort servers |
| [`demo/`](demo/README.md) | A miniature fulfillment center |
| [`ARCHITECTURE.md`](ARCHITECTURE.md) | Why it is built this way |
| [`EVIDENCE.md`](EVIDENCE.md) | What was tested, what was not, and what is missing |
| [`UPSTREAM.md`](UPSTREAM.md) | The pull request, ready to open, and questions for the maintainers |

## Put it into Activepieces

In the platform settings, open **Pieces**, press **Install piece**, stay on **From npm**, and enter
`@appport/piece-appport`. Activepieces 0.95 and before also ask for the version: `0.1.0`. It is one bundled file with no
dependencies.

**To work on the piece,** put it into a checkout of Activepieces instead. This copies it to
`packages/pieces/community/appport`, adds its path to `tsconfig.base.json`, and builds it. Add `appport` to
`AP_DEV_PIECES`.

```bash
./install.sh /path/to/activepieces
```

## Publish it

`npm run publish:packages` in the root of this repository publishes it with the other packages when the version in
`piece/package.json` is not on npm yet. To see the package first:

```bash
./npm/pack.sh
```

That fetches the Activepieces it was tested with into `npm/.activepieces`, builds the piece with Activepieces' own tools,
runs its tests, and leaves the package in `npm/dist` with the licences of all code in it. It needs no Activepieces of
yours, and no Bun: it gets one through `npx` if there is none.

## Connect an application

| Field | |
| --- | --- |
| Application URL | Where `/.well-known/appport` is served |
| Access Token | The token the application gave you. It decides what this connection may do. |
| Webhook Signing Secret | Only for *Event Delivered* |

If Activepieces runs with `AP_NETWORK_MODE=STRICT` and the application is on a private address, add that address to
`AP_SSRF_ALLOW_LIST`.

Give each use its own token with the least it needs. A flow that moves things and an assistant that only looks should be
two connections.

## Use it

1. Add **Read From Capability** or **Use Capability**, pick the connection, then the capability. Its fields appear.
2. For something that must not happen twice, fill in **Idempotency Key** with something that identifies the reason, such
   as the id of the event that started the flow. Left empty, every run is a new request.
3. Choose what **If It Does Not Succeed** does. *Stop* fails the run with the reason. *Continue* returns `outcome`, for a
   router. Treat `unknown` as "it may have happened": use **Check Outcome** with the `requestId`, and do not repeat it.

*New Event* needs an application that keeps an event log (`@appport/core` 1.16.0 or later). *Event Delivered* works with
`@appport/services`: add the flow's webhook URL as an endpoint, with the connection's signing secret.

## Offer capabilities to AI clients

Either let the client use Activepieces' generic tools, or publish chosen capabilities as tools with their own names. The
second is better for anything with effects. [ARCHITECTURE.md](ARCHITECTURE.md#5-mcp) explains both, and
[`demo/activepieces/publish-tool.mjs`](demo/activepieces/publish-tool.mjs) does the second.

## Tests

`npm/pack.sh` runs the piece's unit tests. The contract tests then use what it packed, with Node 26, after `npm install` and
`npm run build` in the root of this repository:

```bash
cd contract && npm ci && npm test
```

Both run in CI.

The demo's own tests are described in [demo/README.md](demo/README.md#tests).
