# AppPort for Activepieces

Use the capabilities and events of any application, service or device that speaks [AppPort](https://github.com/rkendel1/appport)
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

## Contents

| Path | |
| --- | --- |
| [`piece/`](piece) | The piece, laid out as Activepieces lays out its own |
| [`contract/`](contract) | The built piece against real AppPort servers |
| [`demo/`](demo/README.md) | A miniature fulfillment center |
| [`ARCHITECTURE.md`](ARCHITECTURE.md) | Why it is built this way |
| [`EVIDENCE.md`](EVIDENCE.md) | What was tested, what was not, and what is missing |
| [`UPSTREAM.md`](UPSTREAM.md) | The pull request, ready to open, and questions for the maintainers |
| `vendor/` | `@appport/core` 1.16.0, `@appport/server` 1.5.5 and `@appport/physical` 0.2.0, until they are on npm. Only the tests and the demo use them. |

## Put it into Activepieces

**A running Activepieces.** Pack the piece in a checkout of Activepieces, then upload the file under *Platform Admin →
Catalogue → Pieces → Install Piece*, as an archive with the name and version from `piece/package.json`. It is one file of about 100 KB
with no dependencies.

```bash
./install.sh /path/to/activepieces
```

```bash
cd /path/to/activepieces && npm run cli -- pieces build appport
```

The archive is `packages/pieces/community/appport/dist/activepieces-piece-appport-0.1.0.tgz`.

**A development server.** `./install.sh` is enough: it copies the piece to `packages/pieces/community/appport`, adds its
path to `tsconfig.base.json`, and builds it. Add `appport` to `AP_DEV_PIECES`.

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

The piece, inside an Activepieces checkout:

```bash
cd /path/to/activepieces/packages/pieces/community/appport && npx vitest run
```

The contract, with Node 26, after `npm install` and `npm run build` in the root of this repository:

```bash
cd contract && npm install && ACTIVEPIECES_PIECE=/path/to/activepieces/packages/pieces/community/appport npm test
```

The demo's own tests are described in [demo/README.md](demo/README.md#tests).
