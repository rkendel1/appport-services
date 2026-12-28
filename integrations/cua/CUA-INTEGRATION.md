# Using AppPort capabilities from Cua

A Cua application or agent run uses an AppPort provider's capabilities over MCP, which is how Cua uses anyone's tools. Nothing new is installed into Cua; AppPort serves its capabilities with its own MCP projection, `@appport/mcp`.

No Boundry product, FeltKit, FeltDB or account of any kind is involved.

```
Cua application ──── connectMcp(url, headers) ──┐
                                                 ├─ MCP, Streamable HTTP ─► AppPort host ─► provider ─► devices / services
Cua agent run ── AgentRunOptions.mcpServers ─────┘   bearer token in a header     @appport/mcp
                                                                                  @appport/core  (validate → authorize → approvals → execute)
```

## Architecture

**The AppPort host** (`host/app.mjs`) composes published packages only:

| Package | Role |
|---|---|
| `@appport/physical` 0.2.1 | The provider: devices on MQTT, with typed tools per capability, the agent rule, idempotency and outcomes |
| `@appport/core` 1.17.0 | `createApplication`, with `enforceApprovals: true`, an idempotency store and an effect recorder |
| `@appport/authorization` 1.4.2 | Permissions per capability, plus approvals resolved at invocation (`MemoryDelegatedAuthority` here; your approval service in production) |
| `@appport/mcp` 1.5.7 | `createMcpHandler`: the capabilities as MCP tools over Streamable HTTP. Its `context()` turns a bearer token into an AppPort session. |

- **Swapping the provider:** replace `@appport/physical` with any other AppPort provider (Slack, Stripe, calendars, your own) and the Cua side does not change.
- **The Cua side** (`cua-app/example.mjs`) uses `connectMcp` from `@trycua/cua` 0.36.8, which hands the endpoint to the official `@modelcontextprotocol/client` 2.6.0.
- **The lab** (`host/plant.mjs`, `host/device.mjs`) is the example's world: a temperature sensor, a status sign and a vent fan on a Mosquitto broker. The devices are simulated; the provider, broker and protocol are real.

## Install

You need Node.js 26 (`@appport/physical` 0.2.1 requires it) and Mosquitto (`apt-get install mosquitto` or `brew install mosquitto`).

```bash
cd integrations/cua
npm ci
npm test          # the proof: 8 tests, against a real broker
npm run example   # the walkthrough, printing each step
```

## Run the host on its own

```bash
LAB_BROKER_URL=mqtt://127.0.0.1:1883 LAB_BROKER_CREDENTIAL=appport:… APPPORT_TOKENS=./tokens.json PORT=4700 npm run host
```

`tokens.json` maps bearer tokens to who they are:

```json
{
  "<a long random token>": {
    "principal": { "id": "cua-agent", "type": "service", "attributes": { "agent": true } },
    "permissions": ["physical.read", "physical.advise"]
  }
}
```

- **Mark agents as agents** (`attributes.agent: true`). The provider refuses an actuation to an agent unless its configuration opens it (`agents: true`).
- **Give each use its own token**, with the least it needs.

## Discover

From a Cua application:

```ts
import { connectMcp } from "@trycua/cua";

const client = await connectMcp({ url: "http://127.0.0.1:4700/mcp", headers: { authorization: `Bearer ${process.env.APPPORT_TOKEN}` } });
const { tools } = await client.listTools();
```

Each tool carries its `description`, `inputSchema` and `outputSchema`:

- **Generic tools:** `physical_resources_list`, `_get`, `_state` and `physical_actuate` take a resource and a capability.
- **Typed tools:** `physical_ventfan_setspeed` has the fan's own schema (`rpm`, integer 0–2400).
- **The resources themselves:** `physical_resources_list` describes each resource's capabilities, their effect (`read`, `advisory`, `actuation`) and whether agents may use them.

**The tool list is public.** It is the application's manifest, which AppPort keeps public. A call needs a token.

## Invoke

```ts
// A read: no key needed.
await client.callTool({ name: "physical_resources_state", arguments: { resource: "bench-temp" } });

// A consequential capability: the idempotency key goes in _meta. The same key is the same act.
await client.callTool({
  name: "physical_statussign_show",
  arguments: { text: "Run 42 started" },
  _meta: { "dev.appport/idempotencyKey": "run-42-sign" }
});

// An actuation that needs an approval: name it in the invocation context.
await client.callTool({
  name: "physical_ventfan_setspeed",
  arguments: { rpm: 1200 },
  _meta: { "dev.appport/idempotencyKey": "run-42-fan", "dev.appport/invocation": { approvalRef } }
});
```

Results are JSON in the tool's text content, shaped by its `outputSchema`. For example, an action answers `{ invocationId, resource, capability, status: "sent" | "accepted" | "completed" | "failed", output? }`.

## Authentication and authority

| What | Where it is decided | Seen by the model? |
|---|---|---|
| Who is calling | The host's `context()`: bearer token → AppPort session (principal + permissions) | No. The token is a request header. |
| May it call this capability | `permissionAuthorizer`: `physical.read`, `physical.advise`, `physical.actuate` | No |
| May an agent do this actuation | The provider's configuration (`agents`) | No |
| Was it approved | `delegatedAuthorityAuthorizer` resolves `approvalRef` through your approval service. `enforceApprovals` refuses before the handler runs. | Only the reference |
| The device's or service's own credential | The provider's start-time credential, from the host's custody | No |

**Cua does not approve outside MCP tool calls.** Inside a Space, an agent's tool calls are auto-approved, so the provider's authority is the only check, and this host enforces it.

**Approvals in this example** are issued in process: `host.authority.issueApproval({ capabilities, approvedBy, expiresAt })`. In production that is your approval service, implementing `ApprovalVerifier.resolveApproval`.

## Use it from a Cua agent run

With the TypeScript SDK, headers are supported and treated as secrets:

```ts
import { AgentRunMcpServer, AgentRunOptions } from "@trycua/cua";

const appport = AgentRunMcpServer.create({
  name: "appport",
  url: "http://host.docker.internal:4700/mcp",          // as reachable from inside the sandbox
  headers: new Map([["authorization", `Bearer ${process.env.APPPORT_TOKEN}`]]),
  args: [], env: new Map()
});
// options = AgentRunOptions.create({ …, mcpServers: [appport] }); sandbox.agents().run(harness, prompt, options)
```

**What to expect:**

- The **harness** (Claude Code, Codex, …) lists and calls the tools. **Reads work.**
- **Consequential capabilities need `_meta`,** which a harness's model does not set, so expect them to be refused (`INVALID_REQUEST`, no idempotency key). That is safe: nothing is done.
- The **CLI** form `cua agent run … --mcp appport=URL` cannot carry a header, so it suits only a host that needs no token.
- **A run needs `cua-spacesd` in the sandbox.** It is FSL-1.1-MIT; the client code is MIT.

## Errors

A failure is a tool result with `isError: true`. AppPort's error is in `_meta["dev.appport/error"]` as `{ code, category, outcome, retryable }`, plus `details` where there are any. It is never a thrown transport error.

| `code` | `outcome` | Meaning | What to do |
|---|---|---|---|
| `UNAUTHORIZED` | rejected | No token, or an unknown one | Fix the token |
| `FORBIDDEN` | rejected | Not permitted. Or not open to agents. Or `details.reason: APPROVAL_REQUIRED`, or an `APPROVAL_*` refusal. | Get the permission or approval; nothing was done |
| `INVALID_INPUT` | rejected | Outside the input schema (including undeclared fields) | Fix the input |
| `INVALID_REQUEST` | rejected | For example, a consequential capability called without an idempotency key | Send `_meta["dev.appport/idempotencyKey"]` |
| `NOT_FOUND` | rejected | No such resource, or one this caller may not see | — |
| `physical.UNAVAILABLE` | rejected | The device is unreachable; nothing was sent | Retry later |
| `physical.NOT_DELIVERED` | rejected | Certainly not delivered | The same key may try again |
| `EFFECT_OUTCOME_UNKNOWN` (a `CONFLICT`) | unknown | Sent, with no answer | **Do not retry.** Look at the state, or ask `appport.invocation.status` |

## Limitations

- **Harness agents can't run consequential capabilities.** Through a harness, these need `_meta` the model cannot set, so harness agents get read access in practice. See the assessment, §5, for AppPort-side follow-ups.
- **The CLI's `--mcp` has no headers.** An authenticated host needs the SDK.
- **In-memory state.** The example's approvals, idempotency records and effect records are in memory. A restart forgets them; use durable implementations of the same interfaces in production.
- **Not yet run with a model in the loop.** No real `cua agent run` was executed for this proof (`CUA-INTEGRATION-PROOF.md`).
- **The tool list is public by design.** Calls are not.
- **Platforms.** Tested on Linux x64 with Node 26.15.1. `@trycua/cua` ships native packages for macOS, Linux and Windows; only Linux was run.
