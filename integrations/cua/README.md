# AppPort capabilities in Cua

A [Cua](https://github.com/trycua/cua) application or agent run uses an AppPort provider's capabilities over MCP, which is
how Cua uses anyone's tools. AppPort serves them with its own released MCP projection, `@appport/mcp`; Cua connects with
its own `connectMcp`, or `AgentRunOptions.mcpServers`. Nothing is added to Cua, and nothing here needs a Boundry product,
FeltKit, FeltDB or any account.

```bash
npm ci && npm test       # needs Node 26 and mosquitto
npm run example
```

| | |
|---|---|
| [`CUA-INTEGRATION.md`](CUA-INTEGRATION.md) | How to use it: architecture, install, discovery, invocation, authentication, errors, limits |
| [`CUA-INTEGRATION-ASSESSMENT.md`](CUA-INTEGRATION-ASSESSMENT.md) | Cua and AppPort as they are, the four approaches weighed, the boundary chosen, FeltDB, licensing |
| [`CUA-INTEGRATION-PROOF.md`](CUA-INTEGRATION-PROOF.md) | Versions, commands and the actual outputs |
| [`CUA-UPSTREAM-PLAN.md`](CUA-UPSTREAM-PLAN.md) | What to propose to trycua/cua, how, and the risks |
| `host/` | The AppPort host (`app.mjs`), its configuration (`plant.mjs`), the device simulator, and a standalone entry point |
| `cua-app/example.mjs` | The Cua application |
| `test/cua.test.mjs` | The proof, against a real Mosquitto broker |

Status: the example and its tests run on published packages (`@trycua/cua` 0.36.8, `@appport/mcp` 1.5.7,
`@appport/physical` 0.2.1). A real `cua agent run` with a model in the loop has not been run (see the proof).
