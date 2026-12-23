# AppPort in Activepieces: architecture assessment

Read against Activepieces `0.96.0` (commit `b5bfac4c`), `@appport/core` 1.16.0, `@appport/server` 1.5.5 and
`@appport/physical` 0.2.0. Where something was tried rather than read, [EVIDENCE.md](EVIDENCE.md) says so.

## 1. Extension point

One community piece, `@activepieces/piece-appport`. No change to the engine, the API, the web app or the MCP server.

A piece is what Activepieces already turns into everything asked for: actions, triggers, connections, forms, and tools
for AI clients. Its *dynamic properties* let the application behind a connection decide the fields, so a capability
published tomorrow needs no new release of the piece.

Not chosen:

| Alternative | Why not |
| --- | --- |
| Change Activepieces core | Nothing was missing in it. |
| Generate a piece per application | A release for every manifest change, and hundreds of packages. See section 8. |
| Point Activepieces' agent at AppPort's own MCP adapter | Gives an agent tools and gives a flow nothing: no steps, triggers, run history or connections. |

## 2. Boundary

```
Activepieces                         piece                                 AppPort application
flows, runs, schedules,      typed fields, outcomes,          discovery, manifest, authorization,
connections, MCP server      cursors, signatures              invocation, events, devices
                    └─ pieces-framework ─┘        └─ appport/1 over HTTP ─┘
```

The piece speaks the wire protocol and depends on no AppPort package. The protocol is the contract, so an application
written in any language works, and Activepieces takes on no dependency. The risk is that the piece's reading of the
protocol drifts from AppPort's; `contract/` runs the built piece against the real `@appport/core` and `@appport/server`
and compares every error code with `@appport/protocol`'s own classification.

It needs one AppPort application's URL and, usually, a token. It does not need FeltKit, AppBoundry, AuthBoundry, FeltDB
or Org EVE.

## 3. Capabilities become actions

The manifest is read when a form opens. The step is one generic action; the fields are the capability's own.

| AppPort | In the builder |
| --- | --- |
| `name@version`, description | Entry in the *Capability* list |
| `input` JSON Schema | Typed fields: required, enum, default, limits, nested objects as `parent/child`, arrays of objects as rows |
| `effect`, permissions, approval, idempotency | Shown above the fields, before anyone runs it |
| Schemas a form cannot express | A JSON field that carries its schema in the description |
| `output` | The step's `output`, with `outcome`, `requestId`, `capability` and the authorization decision |

Two actions rather than one: *Read From Capability* accepts only what the manifest declares as an observation, so a
person or an AI client can be given reading without being given effects. Undeclared effects count as consequential.

A call ends as succeeded, rejected, failed or unknown. Unknown is its own answer: a deadline that passed while a gate was
moving is not a failure. The piece never retries, and *Check Outcome* asks what happened without running anything again.

## 4. Events become triggers

| Trigger | Uses | Good for |
| --- | --- | --- |
| *New Event* (polling) | `appport.events.read@1` with a stored cursor | Any network position. Catches up after downtime. Says when the log no longer reaches back far enough. |
| *Event Delivered* (webhook) | The signed deliveries of `@appport/services`, unchanged | Seconds instead of a polling interval |

Only events in the manifest can be selected. Each run gets the event's id, time, name, version, payload and delivery
details. Signature, age (5 minutes) and repeated ids are checked before a run starts. An event is not a tool, and the
piece never makes one look like it.

## 5. MCP

Activepieces has two routes, and both work with this piece as it is.

1. **Its generic tools.** `ap_research_pieces`, `ap_resolve_property_options` and `ap_resolve_property_chain` find a
   capability and its fields, and `ap_run_action` runs it. Nothing has to be prepared.
2. **A flow with the MCP trigger.** It becomes a tool with its own name, description and parameters, such as
   `station1_gate_route`. The demo's `publish-tool.mjs` makes such a flow from a capability's own form, through the public
   API, for the capabilities someone picks.

Limits found in Activepieces, not worked around:

- Parameters of the MCP trigger are text, number, boolean, date, list and object. An enum or a nested shape survives only
  in the description. The application still refuses input that does not fit.
- `ap_run_action` may use every connection in the project. Where one of them can move something, switch that tool off and
  publish chosen capabilities (the demo does), or keep that connection in another project.
- A tool backed by a flow uses the same workers as every other flow. With one worker, a flow that waits for an agent
  whose tools are flows waits forever. Hand over to the agent and pause instead, which releases the worker.

## 6. Authority

```
Listed in the manifest ≠ offered as a tool ≠ allowed for this connection ≠ accepted by the device
       discovery           Activepieces              AppPort                  interlocks
```

- The connection's token is the only authority the piece has. The application decides on every call, by its principal.
- Two connections to one application are two principals. The demo's flow may move the gate, and its assistant may not.
- The token is sent to the connection's origin only. Redirects are not followed. It is not logged or put in output.
- An approval reference is passed on for the application to verify. It grants nothing by itself.

## 7. What AppPort lacked

| Problem found | Change, for every consumer |
| --- | --- |
| Someone outside the process could not read events after the fact, or know that some were missed | `EventLog` and the reserved capability `appport.events.read@1`, in the protocol, core and server |
| Physical devices had one generic operation, so its input was opaque and permission was all or nothing | `@appport/physical/typed`: each device function as a capability with its own name, schema, effect and permission |
| Physical events could not be published as typed events | `publishPhysicalEvents` in the same place |

## 8. Smallest useful implementation

One piece: a connection, four actions, two triggers. Nothing generated.

Specialized pieces were considered and not built. For flows, dynamic fields already give what a generated piece would.
For AI clients a real name matters, and a published flow gives it without a package to release. A generated piece would be
worth having for an application with many users who want its own logo and search entry; the manifest has all it needs.
