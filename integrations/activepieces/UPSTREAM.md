# Upstream contribution to Activepieces

**Not opened.** Activepieces has [paused unsolicited pull requests](https://github.com/activepieces/activepieces/blob/main/CONTRIBUTING.md)
from outside its core team and closes them automatically. It asks others to publish pieces as packages of their own. So:

1. The piece is a package of our own, `@appport/piece-appport`, which any Activepieces can install by name. This needs
   nobody's permission.
2. Talk to the maintainers first, with the demo, which `npx @appport/activepieces-demo` starts, and the questions below. If they want it, they put `keep-open` on the pull
   request.
3. Then run `./install.sh <their checkout>` on a branch, commit, and use the text below.

`piece/` is written as Activepieces writes its own pieces, with their name and a `logoUrl` on their CDN, where only they can
put the file. `npm/` gives the package our name and brings the logo along.

## Size

About 1,600 lines of source and 600 of tests, against a guideline of about 400 changed lines. It splits into a stack in
which each part is useful by itself:

| | | Lines, about |
| --- | --- | --- |
| 1 | Connection, manifest, *Find Capabilities and Events* | 650 |
| 2 | Typed fields, *Read From Capability*, *Use Capability*, *Check Outcome* | 700 |
| 3 | *New Event* and *Event Delivered* | 250 |

## Questions for the maintainers

1. **Is a protocol piece welcome,** as MCP and HTTP are, or should it stay a package outside?
2. **Could MCP trigger parameters carry a schema?** Today they are text, number, boolean, date, list and object. Enums and
   nested input survive only in the description. A JSON Schema per parameter would serve every flow published as a tool.
3. **Could `ap_run_action` be limited to chosen connections?** It may use every connection in a project. That is a lot to
   give an AI client where one of them can move or pay for something. Now the choice is between switching it off and using
   another project.
4. **Should a flow that waits for an agent release its worker?** With one worker, a flow that waits for an agent whose MCP
   tools are flows of the same project waits until it times out. The demo hands over and pauses. It might deserve a line in
   the documentation.
5. **Is there a preferred place for "outcome unknown"?** A step either succeeds or fails. The piece returns `outcome` and
   lets the flow decide. A third state in the run history would serve payments as well as devices.

## Pull request

**Title:** `feat(pieces): add AppPort piece`

**Labels:** `🌟 feature`, `🧩 area/third-party-pieces`

---

## Description

Adds a piece for [AppPort](https://www.npmjs.com/package/@appport/protocol), an open protocol with which an application publishes what
it can do and which events it has: capabilities with JSON Schemas, effects, permissions and events.

**The problem.** Internal services and devices have no piece. People reach them with the HTTP piece and rebuild the same
things by hand: the shape of the input, which calls change something, what a timeout means, how not to do it twice, how to
hear about events. An AI client that uses such a flow sees none of it either.

**What it adds.** Connect an application by its URL. Its capabilities appear in a list, each with its own typed fields,
description, effect and permissions, read from the application when the form opens. A capability added to the application
tomorrow is there tomorrow, without a new release.

- **Read From Capability** accepts only what is declared read-only.
- **Use Capability** reports succeeded, rejected, failed or unknown. It never retries by itself.
- **Check Outcome** asks what happened to an earlier call, without running it again.
- **Find Capabilities and Events** lists what there is, for a flow or an AI client.
- **New Event** polls the application's event log from a stored cursor, and says so when events were lost.
- **Event Delivered** receives signed webhooks, and drops repeated, old and wrongly signed ones.

**How it works.** Dynamic properties turn a JSON Schema into fields: required and optional, enums, defaults, limits, nested
objects, and arrays of objects as rows. What a form cannot express becomes a JSON field with its schema in the
description. The piece adds no dependency. It speaks the protocol over HTTP with `pieces-common`.

**MCP.** Nothing was changed. `ap_research_pieces`, `ap_resolve_property_options`, `ap_resolve_property_chain` and
`ap_run_action` find, describe and run capabilities as they are. A flow with the MCP trigger gives one a name of its own.

**Example.** A flow holds an order when a customer asks for it:

1. *New Event*: `orders.flagged`
2. *Use Capability*: `orders.hold@1`, Order ID `{{trigger.payload.orderId}}`, Reason `damaged`, Idempotency Key
   `{{trigger.eventId}}`

A larger one, a miniature fulfillment center with a sensor, a gate, an order database, an approval and an assistant over
MCP, is [here](https://github.com/rkendel1/appport-services/tree/main/integrations/activepieces/demo). Its station is
simulated in the recorded runs.

**Security.** The piece sends requests to an address the user gives, handles a token and a signing secret, and checks
signatures.

- Requests go through `pieces-common` and so through the engine's SSRF guard. Redirects are not followed.
- The token is sent to the connection's origin only, and is not logged or put in output or errors.
- Signatures are HMAC-SHA256 over the time and the raw body, compared in constant time, and refused after 5 minutes.
- Seeing a capability gives nobody the right to use it. The application decides on each call, by the connection's token.

**Limits.** Streaming capabilities are left out. *New Event* needs an application that keeps an event log. A schema that
uses `oneOf` between shapes becomes a JSON field. The logo has to be put on the CDN.

## How was this tested?

- Unit tests: `packages/pieces/community/appport`, `vitest run`
- Contract tests: the built piece against real AppPort servers over HTTP, and against webhooks signed by the real sender
- In Activepieces CE, built from this repository, and in the released 0.95.0 image: connecting, dynamic lists and fields, both triggers, all four actions,
  the generic MCP tools, and flows published as MCP tools
- Not tested: EE, Cloud

### Breaking change?  (required — CI fails if this is left unedited)

- [x] no — reviewed, not breaking
- [ ] yes — technical (removed/renamed API field or endpoint, dropped column, new required field, removed/required env var)
- [ ] yes — functional (default/limit/behaviour change, new self-hosted setup step)

### Security impact?  (required — CI fails if this is left unedited)

- [ ] no — reviewed, no security impact
- [x] yes — security-sensitive (call out the risk and mitigation in the description above)

🤖 Generated with [Claude Code](https://claude.com/claude-code)

https://claude.ai/code/session_01HaRh2Bx5SmgnvfWCyUZEj5
