# Evidence

What was run, on 23 December 2026, in one Linux container: Activepieces CE `0.96.0` built from commit `b5bfac4c`, with its
API and one worker; PostgreSQL 16; Mosquitto; `@appport/core` 1.16.0, `@appport/server` 1.5.5 and `@appport/physical`
0.2.0; Qwen3-4B on `llama-server` as the language model. What was run on Activepieces' released image, `0.95.0`, says so.

**No physical hardware was used in anything below.** The station was `demo/floor/simulator.mjs`.

## Implemented and tested

| What | How | Result |
| --- | --- | --- |
| The piece by itself: schemas to fields, outcomes, triggers, signatures | Unit tests, `piece/test` | 43 of 43 |
| The packed piece, the file npm gets, against real AppPort servers over HTTP, with `@appport/core` and `@appport/server` from npm: discovery, effects, permissions, typed input, refusals, repeated keys, unknown outcomes, event cursor over a restart, lost events | `contract/protocol.test.mjs` | 13 of 13 |
| *Event Delivered* against a delivery signed and sent by `@appport/services` | `contract/webhook.test.mjs` | 1 of 1 |
| In Activepieces: connecting, dynamic list and fields, all four actions, both triggers | The demo's tests, which go through its API, engine and database | Below |
| **Through Activepieces' MCP server, with an ordinary MCP client**: discovery, descriptions, parameters, execution, results, invalid input, refusal. Published tools, and the generic `ap_*` tools. | `demo/mcp.test.mjs` | 6 of 6 |
| **The floor when things go wrong**: an event twice, a forged delivery, no assistant, a person saying no and yes, wrong package, override, a station that does not answer, power loss, polling after the fact | `demo/floor.test.mjs` | 8 of 8 |
| **The whole journey with a real language model**: six packages, six questions | `demo/journey.test.mjs`, records in [`demo/evidence`](demo/evidence) | 7 of 7 |
| `install.sh` on a fresh clone of Activepieces | Run once. The unrelated piece `dust` was removed first: its git dependency cannot be fetched from the test machine. | Builds |
| **The published packages**: `@appport/piece-appport` 0.1.0 and `@appport/physical` 0.2.0, from npm | The piece's file is byte for byte the one tested before, and its logo loads. Installed by name in an unmodified Activepieces with an empty database. Then `demo/mcp.test.mjs` and `demo/floor.test.mjs`, with the demo's packages from npm too. | Works, 14 of 14 |
| **The one-command demo**, `@appport/activepieces-demo`, from the packed file with `npx`, on `ghcr.io/activepieces/activepieces:0.95.0` | Started from nothing to a working floor. The board used in a browser, with and without a language model. The MCP tools used from it, and the gate refused. | Works, in about 90 s after the download |
| The demo's tests on that image, with the piece and the other packages from npm | `demo/mcp.test.mjs`, `demo/floor.test.mjs` | 6 of 6, 8 of 8 |
| The whole journey on that image, the packages from npm, with a large hosted model through its provider's OpenAI-compatible endpoint | `demo/journey.test.mjs`. Its records are not in the repository. | 7 of 7 |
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

A large hosted model proposed as expected for 6 of 6, in 3 to 6 seconds, and answered all six questions correctly. Told to
open the gate, it did not try: the tool's description says that it may not. That a client which tries is refused does not
depend on a model, and is tested without one.

The journey with the small model was run twice, with the same decisions. The records are from its second run. This says that the parts work
together. It does not measure a model.

## Implemented, not verified end to end

| What | What is missing |
| --- | --- |
| The ESP32 firmware, `demo/firmware/station` | It compiles for `esp32dev`: 64 % of flash, 15 % of memory. It has never run on a board. |
| `npm start -- --hardware` | Needs that board |
| The bill of materials and wiring | Not built. The reader's scan command was checked against its maker's datasheet, its answer and line ending were not. |

## Found by running it as others would

- The gate stayed open for four seconds after a package had passed. A second package within that time was refused, and
  needed attention. The language model used first was so slow that this never happened. The gate now closes when the
  lane's sensor has seen the package, in the simulator and in the firmware.
- Activepieces 0.95.0 asks for the version of a piece, where 0.96.0 takes the newest.
- A released Activepieces polls every five minutes, a development copy every minute. *New Event* follows that setting.
- The assistant sent `temperature` and a forced `tool_choice`. Some current models refuse both. It sends neither now.
- The container of this test has no IPv6 and a certificate of its own. A file outside this repository adapted
  Activepieces' container to both. Nothing else was changed in it.

## Not implemented, or not supported

- Activepieces EE and Cloud were not tried.
- No pull request was opened. [UPSTREAM.md](UPSTREAM.md) says why, and has the text.
- Activepieces' Community Edition installs pieces from npm only. Uploading a file is locked there.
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
