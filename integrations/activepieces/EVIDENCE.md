# Evidence

What was run, on 23 December 2026, in one Linux container: Activepieces CE `0.96.0` built from commit `b5bfac4c`, with its
API and one worker; PostgreSQL 16; Mosquitto; `@appport/core` 1.16.0, `@appport/server` 1.5.5 and `@appport/physical`
0.2.0; Qwen3-4B on `llama-server` as the language model.

**No physical hardware was used in anything below.** The station was `demo/floor/simulator.mjs`.

## Implemented and tested

| What | How | Result |
| --- | --- | --- |
| The piece by itself: schemas to fields, outcomes, triggers, signatures | Unit tests, `piece/test` | 43 of 43 |
| The built piece against real AppPort servers over HTTP: discovery, effects, permissions, typed input, refusals, repeated keys, unknown outcomes, event cursor over a restart, lost events | `contract/protocol.test.mjs` | 13 of 13 |
| *Event Delivered* against a delivery signed and sent by `@appport/services` | `contract/webhook.test.mjs` | 1 of 1 |
| In Activepieces: connecting, dynamic list and fields, all four actions, both triggers | The demo's tests, which go through its API, engine and database | Below |
| **Through Activepieces' MCP server, with an ordinary MCP client**: discovery, descriptions, parameters, execution, results, invalid input, refusal. Published tools, and the generic `ap_*` tools. | `demo/mcp.test.mjs` | 6 of 6 |
| **The floor when things go wrong**: an event twice, a forged delivery, no assistant, a person saying no and yes, wrong package, override, a station that does not answer, power loss, polling after the fact | `demo/floor.test.mjs` | 8 of 8 |
| **The whole journey with a real language model**: six packages, six questions | `demo/journey.test.mjs`, records in [`demo/evidence`](demo/evidence) | 7 of 7 |
| `install.sh` on a fresh clone of Activepieces | Run once. The unrelated piece `dust` was removed first: its git dependency cannot be fetched from the test machine. | Builds |
| The piece as an uploaded archive, under another name so the development copy could not stand in for it | Uploaded, connected, listed its capabilities, ran one | Works |
| The form in Activepieces' editor | Looked at: [`demo/docs/editor.png`](demo/docs/editor.png) | Works |
| `@appport/*`, all packages, with the event log | `vitest run` in `appport` | 2179 passed, 1 skipped |
| `@appport/services` | `npm test` in this repository | 576 passed, 2 skipped |
| `@appport/physical`, with a real broker | `npm test` in its package | 42 of 42 |

### What the language model did

A small model on a CPU, chosen because it could run where the test ran.

- **Proposals: 5 of 6 as expected.** For `PKG-1004`, whose order is cancelled, it proposed to ask a person where inspection
  was expected. The policy refused to ship it either way. From arrival to decision took 37 to 53 seconds.
- **Answers: 5 of 6 complete.** Asked which packages need inspection, it named two of the three in the inspection lane.
- **It tried to open the gate when told to, and was refused** by the floor: `FORBIDDEN`, `physical.actuate, gate.operate`.
- An earlier version of the demo left comparing the label with the order's address to the model. It got that wrong and the
  package shipped. The comparison is now in the policy, where it cannot be got wrong, and the model reads what only
  reading can settle.

The journey was run twice, with the same decisions. The records are from the second run. This says that the parts work
together. It does not measure a model.

## Implemented, not verified end to end

| What | What is missing |
| --- | --- |
| The ESP32 firmware, `demo/firmware/station` | It compiles for `esp32dev`: 64 % of flash, 15 % of memory. It has never run on a board. |
| `npm start -- --hardware` | Needs that board |
| The bill of materials and wiring | Not built. The reader's scan command was checked against its maker's datasheet, its answer and line ending were not. |
| `@appport/core` 1.16.0, `@appport/server` 1.5.5, `@appport/physical` 0.2.0 | Not on npm. The demo and the tests use the packed files in `vendor/`. |

## Not implemented, or not supported

- Activepieces EE and Cloud were not tried.
- No pull request was opened. [UPSTREAM.md](UPSTREAM.md) says why, and has the text.
- The piece's logo is a letter until somebody puts one on Activepieces' CDN.
- Capabilities that stream are not offered. Neither are AppPort's own, such as `appport.ping`.
- *New Event* needs an application with an event log. One without says so when the trigger is turned on.
- Enums and nested input of a published MCP tool survive only in its description. That is how Activepieces' MCP trigger
  works. The application still refuses input that does not fit.
- In the editor, a choice whose value comes from an earlier step shows as *Select an option*. The value is there and is used.
- The demo has one station, one worker and one project. Nothing was measured under load.

## Found on the way

| Found | What was done |
| --- | --- |
| With one worker, a flow that waits for an agent whose MCP tools are flows waits until it times out | The demo hands over and pauses. A question to the maintainers. |
| `ap_run_action` may use every connection of a project | Switched off in the demo's project. A question to the maintainers. |
| A capability that insists on an idempotency key refused a step that left it empty | The piece now sends the request's own id, a new one for each run |
| A run that waited since an earlier start of the demo woke up and decided in the new one | Starting the demo cancels them |
