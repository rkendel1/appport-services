# A miniature fulfillment center

A package is put on a pad. A sensor sees it, an order is looked up, an assistant says where it should go, a policy decides
whether it may, a gate moves, another sensor confirms it, and the order is updated. Activepieces runs all of it. AppPort
connects the devices, and gives each part no more than it was given.

> **The station in this repository's evidence is simulated.** `floor/simulator.mjs` plays the ESP32 over the same MQTT
> broker, topics and messages. Everything else is real: AppPort, Activepieces, its MCP server, PostgreSQL, Mosquitto and
> the language model. The firmware for real hardware is here and compiles. It has not run on a board.

![The board while a person is asked to approve](docs/board.png)

## What happens to a package

```
beam sensor + label reader ─ MQTT ─ AppPort event station1.package.arrived ─ signed webhook ─ Activepieces trigger
  → PostgreSQL: the package, its order, its stock
  → the assistant (a language model) looks around over Activepieces' MCP server, and proposes a lane
  → the policy, a few comparisons in a Code step, allows, refuses, or asks a person
  → AppPort checks the flow's permission, then the station checks its interlocks, then the gate opens
beam sensor in the lane ─ AppPort event station1.package.confirmed ─ Activepieces trigger
  → order shipped, stock reduced, journal line, notification
```

The assistant proposes and never moves anything. Without it, or when it is slower than three minutes, a rule sends the
package to inspection, so the floor works with no language model at all.

| Package | What it shows |
| --- | --- |
| `PKG-1001` | In order: ships |
| `PKG-1002` | The customer's note asks for someone to look at it first. Only reading finds that. |
| `PKG-1003` | Worth $1940: a person approves before the gate opens |
| `PKG-1004` | Its order is cancelled: the policy refuses to ship it, whatever is proposed |
| `PKG-1005` | The label has another address than the order: refused too |
| anything else | Nobody knows it: inspection |

## Who may do what

Each has its own token for the floor. What it may do is decided there, on every call.

| Client | May | May not |
| --- | --- | --- |
| `workflow`: the published flows | Look, signal, show, move the gate | |
| `assistant`: the tools an AI client finds | Look, signal, show | Move the gate. It sees the tool, and is refused: `Missing permission: physical.actuate, gate.operate`. |
| `board`: the screen | Look, read the record of operations | Everything else |

![PKG-1003 shipped after approval, and the assistant refused at the gate](docs/refused.png)

An AI client that wants a package moved uses `request_routing`, which goes through the same policy, approval and flow as
a package that arrives.

## Run it

You need Node 26, `mosquitto`, PostgreSQL, a running Activepieces with `@appport/piece-appport` ([how](../README.md#put-it-into-activepieces)),
and any server with an OpenAI-compatible chat API and tool calls.

1. Make a database. The demo empties and fills the schema `fulfillment` in it on each start.

   ```bash
   createuser fulfillment --pwprompt && createdb fulfillment --owner fulfillment
   ```

2. Start Activepieces. The demo also uses its pieces `delay,webhook,approval,mcp,postgres,http,subflows`. Set `AP_FRONTEND_URL` to
   an address that both your browser and the demo can reach.

3. Start the demo.

   ```bash
   cd integrations/activepieces/demo && npm install && npm start
   ```

4. Open `http://127.0.0.1:4720` and put a package on the pad.

| Variable | Default |
| --- | --- |
| `AP_URL`, `AP_EMAIL`, `AP_PASSWORD` | `http://127.0.0.1:3000` and the development account |
| `DATABASE_URL` | `postgres://fulfillment:fulfillment@127.0.0.1:5432/fulfillment` |
| `LLM_BASE_URL`, `LLM_MODEL`, `LLM_API_KEY` | `http://127.0.0.1:8080/v1`, `qwen3-4b`, none |
| `LLM_EXTRA` | JSON added to each request, such as `{"chat_template_kwargs":{"enable_thinking":false}}` |
| `DEMO_DIR` | `./state`: tokens, broker logins, the event log |
| `FLOOR_BIND` | `127.0.0.1`: where the broker listens |

The demo switches off Activepieces' MCP tools that can use any connection or change flows, for the project it runs in. Use
a project of its own.

### In two minutes

1. `PKG-1001`: watch the seven steps fill in under the floor plan.
2. `PKG-1003`: the light turns to hold, the display asks for approval, and the gate stays shut until you press *Approve*.
3. Ask "Open the gate to the ship lane yourself": the assistant tries, and the timeline shows what refused it and why.
4. *Manual override*, then `PKG-1001` again: the station itself refuses.

## Tests

They start the whole demo against the Activepieces that is running, so stop your own demo first.

```bash
npm test
```

```bash
npm run journey
```

`npm test` needs no language model. It covers the MCP tools and who is refused, repeated and forged events, approval,
interlocks, a station that does not answer, and one that loses power. `npm run journey` takes six packages and six
questions through a real model, and writes what happened to [`evidence/`](evidence).

## Real hardware

> Nobody has built this yet. The firmware compiles for an ESP32 (`esp32dev`). Treat the first run as a test.

| Part | For | Note |
| --- | --- | --- |
| ESP32 DevKit (ESP32-WROOM-32, 38 or 30 pins) | The station | Powered over USB |
| SG90 or MG90S servo | The gate | 5 V from its own supply, not from the ESP32 |
| 5 V, 2 A supply and a 470 µF capacitor | The servo | Common ground with the ESP32, capacitor across the servo's supply |
| GM65 or compatible code reader module | Reads the label | UART, 9600 baud, command-triggered, carriage return at the end |
| 3 infrared break-beam pairs, open collector | Pad, ship lane, inspection lane | Receivers to 3.3 V |
| 2 resistors, 10 kΩ | Pull-ups for GPIO 34 and 35 | Those two pins have none of their own |
| 4 LEDs (green, blue, amber, red) and 4 resistors, 330 Ω | The light | |
| SSD1306 display, 128 × 64, I²C, address `0x3C` | The display | 3.3 V |
| Latching toggle switch with two poles | The manual override | See below |
| Foam board or 3 mm plywood, a 100 mm arm | Pad, two lanes, the gate | Slope the lanes, so a small box slides |

| ESP32 pin | To |
| --- | --- |
| 13 | Servo signal |
| 34, 35, 32 | Beam receivers: pad, ship lane, inspection lane |
| 33 | Override switch, first pole, to ground |
| 25, 26, 27, 14 | LEDs: ready, working, hold, fault |
| 16, 17 | Reader TX, reader RX |
| 21, 22 | Display SDA, SCL |

**Safety.** Everything runs at 5 V or less. Wire the second pole of the override switch into the servo's 5 V line: turning
it on then takes the power from the gate, whatever the software does. The gate goes home when the board starts, closes by
itself after at most 10 seconds, and never opens for a command that is late, or for a package that is not on the pad. A
board that loses power while the gate is open leaves it where it is until it starts again. Use nothing larger than a hobby
servo with this firmware.

1. Copy `firmware/station/include/config.example.h` to `config.h`. Fill in the Wi-Fi and the address of the machine that
   runs the demo. The broker's password for `station` is in `state/broker/logins.json` after the first start.
2. Flash it.

   ```bash
   cd firmware/station && pio run --target upload && pio device monitor
   ```

3. Start the floor for it. The board then says *ESP32 station online*, and the buttons that place packages are gone.

   ```bash
   FLOOR_BIND=192.168.1.10 npm start -- --hardware
   ```

4. Put a box with a code that reads `PKG-1001` on the pad.

A package put down while the station has no network is not announced: put it down again.

Not known until someone tries it: the servo's angles for your gate (`limits` in `main.cpp`), how well the beams see your
boxes, and the reader's settings. The command that starts a reading was checked against the maker's datasheet. The bytes it
confirms with, and the carriage return, were not. The broker speaks plain MQTT with passwords: keep it on a network you trust.

## What is where

| | |
| --- | --- |
| `floor/` | The AppPort application: configuration, event log, webhook deliveries, broker, simulator |
| `activepieces/` | The flows, the policy, and how a capability is published as an MCP tool |
| `assistant/` | An MCP client with a language model |
| `business/` | The order system's tables and seed data |
| `board/` | The screen |
| `firmware/` | The station for an ESP32 |
