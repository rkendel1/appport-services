# AppPort × Cua: proof

Recorded on 2026-12-28 on Linux x64 (a cloud container), by running everything below. No step is described that was not run, except those listed under "Not verified".

## Versions

| Component | Version | How it was obtained |
|---|---|---|
| Node.js | 26.15.1 | nodejs.org binary |
| Mosquitto | 2.0.18 | `apt-get install mosquitto` |
| `@trycua/cua` | 0.36.8 (MIT) | npm. Its native package for linux-x64 loads; `npx cua --version` prints `cua 0.36.8`. |
| `@modelcontextprotocol/client` | 2.6.0 | npm, the optional peer of `connectMcp` |
| `@appport/mcp` | 1.5.7 | npm |
| `@appport/core` | 1.17.0 | npm |
| `@appport/authorization` | 1.4.2 | npm |
| `@appport/protocol` | 1.9.1 | npm |
| `@appport/physical` | 0.2.1 | npm, the released provider (not the unreleased 0.3.0) |
| `mqtt` | 5.18.1 | npm, used by the device simulator only |
| trycua/cua source read | `7b45c0f` | git |

Exact dependency versions are pinned in `package.json` and `package-lock.json`.

## Commands

```bash
cd integrations/cua
npm ci
npm test
npm run example
npx --no-install cua --version
npx --no-install cua agent run --help
```

## `npm test`

```
✔ a Cua application discovers the provider's capabilities, each with its description and schemas (1280.63523ms)
✔ the provider's resources and their state are read as structured results (22.930924ms)
✔ an advisory capability is invoked with its contract and the device receives exactly that (15.208789ms)
✔ errors come back as tool errors with AppPort's code, category and outcome, never as a thrown transport error (24.351897ms)
✔ no credential reaches anything the model could see (74.947533ms)
✔ authority is the provider's: a token's permissions, and the provider's own rule for agents (49.914734ms)
✔ an actuation needs an approval the provider's authority issued, and then acts once (22.302498ms)
✔ nothing from the Boundry stack, FeltKit, FeltDB or Org EVE is installed (1.365964ms)
ℹ tests 8
ℹ suites 0
ℹ pass 8
ℹ fail 0
ℹ cancelled 0
ℹ skipped 0
ℹ todo 0
ℹ duration_ms 1956.871943
```

What each test proves, against the real stack (Cua client → `@appport/mcp` → AppPort → `@appport/physical` → Mosquitto → devices):

| Test | Requirement from the brief |
|---|---|
| discovers the provider's capabilities, each with its description and schemas | 1, 2 |
| resources and their state are read as structured results | 3, 4 |
| an advisory capability is invoked … the device receives exactly that | 3, 4 |
| errors come back as tool errors with AppPort's code, category and outcome | 5 |
| no credential reaches anything the model could see (tokens, broker and device passwords absent from tool lists, results, errors and the provider's log) | 6 |
| authority is the provider's: permissions, anonymous and unknown callers, the agent rule | 7 |
| an actuation needs an approval … then acts once (refused `APPROVAL_REQUIRED` with nothing reaching the fan; approved → `completed`, `rpm: 1200`; repeat → same answer, one command; the approval covers only what it names; revoked → refused) | 7 |
| nothing from the Boundry stack, FeltKit, FeltDB or Org EVE is installed (checked in the lockfile) | 8 |

Three consecutive runs gave 8/8 each time.

## `npm run example` (output as printed)

```
── Started the lab
AppPort host at http://127.0.0.1:37213/mcp, devices on mqtt://127.0.0.1:39081

── Discovered tools
physical_actuate: Runs an `actuation` capability: it changes physical state
physical_advise: Runs an `advisory` capability: it tells people or devices something and changes no process
physical_discovery_list: Devices that announced themselves on a connection
physical_events_read: The next events, waiting up to `waitMs` for one
physical_events_submit: For a gateway: hands over an event of a resource on its connection
physical_health: Each connection's state and the events waiting to be taken
physical_query: Asks a resource something now, through one of its `read` capabilities
physical_resources_get: One registered resource: what it is, and the schemas of what it reports and can do
physical_resources_list: The physical resources registered for the caller's tenant, with their properties, events and capabilities
physical_resources_resolve: The registered resource a scanned QR code or NFC tag names, among those the caller may see
physical_resources_state: What the resource last reported, when, and whether it is reachable
physical_statussign_show: Status sign: Show one line of text on the bench's status sign
physical_ventfan_setspeed: Vent fan: Set the vent fan's speed
physical_ventfan_stop: Vent fan: Stop the vent fan

── Inspect physical_ventfan_setspeed
{
  "inputSchema": {
    "type": "object",
    "properties": {
      "rpm": {
        "type": "integer",
        "minimum": 0,
        "maximum": 2400
      }
    },
    "required": [
      "rpm"
    ],
    "additionalProperties": false
  }
}

── physical_resources_state bench-temp
{
  "celsius": {
    "value": 22.6,
    "unit": "Cel",
    "at": "2026-12-28T23:10:47.557Z",
    "receivedAt": "2026-12-28T23:10:47.558Z",
    "provenance": {
      "connection": "lab",
      "protocol": "mqtt",
      "source": "lab/bench-temp/telemetry",
      "time": "device"
    }
  }
}

── physical_statussign_show
{
  "invocationId": "7235814b2590449d39a62d05032d7bef",
  "resource": "status-sign",
  "capability": "show",
  "status": "sent",
  "at": "2026-12-28T23:10:48.263Z"
}

── An unknown resource
{
  "code": "NOT_FOUND",
  "category": "not_found",
  "outcome": "rejected",
  "retryable": false
}

── physical_ventfan_setspeed without approval
{
  "code": "FORBIDDEN",
  "category": "forbidden",
  "outcome": "rejected",
  "retryable": false,
  "details": {
    "reason": "APPROVAL_REQUIRED"
  },
  "message": "FORBIDDEN: physical.ventfan.setspeed@1 requires an approval the authorizer has verified"
}

── physical_ventfan_setspeed with the operator's approval
{
  "invocationId": "0590d0d83a9535ad0bac68c01c722b39",
  "resource": "vent-fan",
  "capability": "setSpeed",
  "status": "completed",
  "at": "2026-12-28T23:10:48.321Z",
  "output": {
    "rpm": 900
  }
}

── The fan now
{
  "rpm": 900
}
```

## Cua's agent-run configuration (run, not executed as a run)

- `npx --no-install cua agent run --help` lists:

  ```
  --mcp <NAME=URL>   An MCP server for the agent: NAME=URL (HTTP, as reachable inside the sandbox) or NAME=cmd:COMMAND ARGS... (stdio, run in the sandbox)
  ```

  It lists no header option.
- The released SDK builds the server entry with a header:

  ```
  AgentRunMcpServer: {"url":"http://host.docker.internal:4700/mcp","headers":["authorization"],"args":[],"env":{},"name":"appport"}
  AgentRunOptions fields: function
  ```

## Observed behaviour worth knowing

- **The tool list is open; calls are not.** An unknown token still lists tools, because the manifest is public by design. Its calls are refused `UNAUTHORIZED` / `rejected`.
- **The idempotency key only comes from `_meta`.** A consequential capability called without `_meta["dev.appport/idempotencyKey"]` is refused `INVALID_REQUEST`, and nothing is sent.
- **Undeclared input is refused.** An extra field in the input (here a `target` topic) gives `INVALID_INPUT`: a caller cannot name an address.

## Not verified

1. **A real `cua agent run`** (Claude Code, Codex or another MCP-capable harness in a Cua sandbox) calling this host. It needs:
   - a model credential;
   - a sandbox image with `cua-spacesd` (FSL);
   - the host reachable from inside the sandbox.

   None of these was set up here. Expected from the source: the harness lists the tools and reads work; consequential calls are refused for lack of `_meta`.
2. **The Python SDK's MCP helpers** against this host.
3. **macOS and Windows.**
4. **A durable approval service, idempotency store and effect recorder.** The example uses the in-memory ones that AppPort ships.

## Limitations of the proof

- **The devices are simulated.** The protocol, broker, provider and authorization are real.
- **Approvals are issued in process by the test,** standing in for an operator's approval service.
