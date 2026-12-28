/**
 * The lab the proof uses, as an operator writes it for @appport/physical: a bench with a temperature sensor, a status
 * sign that shows a line of text, and a vent fan whose speed can be set. They speak MQTT through one broker; nothing
 * here is Cua-specific, and the same configuration serves any AppPort host.
 *
 *   read        the sensor's state, by anyone holding physical.read
 *   advisory    the sign (it tells people something and changes no process), open to agents
 *   actuation   the fan (it changes physical state). Setting its speed is open to agents, and the host requires an
 *               approval for it; stopping it is not open to agents at all (`agents` unset: the provider's default for
 *               an actuation), whatever the agent holds.
 */
const NONE = { type: "object", properties: {}, additionalProperties: false };

export function lab({ brokerUrl, credential = "connection-1" }) {
  return {
    connections: {
      lab: { protocol: "mqtt", url: brokerUrl, credential, clientId: "appport-cua-lab" }
    },
    resources: [
      { id: "bench", type: "space.room", name: "Lab bench" },
      {
        id: "bench-temp", type: "sensor.temperature", name: "Bench temperature", location: "bench", connection: "lab",
        state: "lab/bench-temp/telemetry", timePath: "ts", staleAfterSeconds: 30, reportEverySeconds: 1,
        properties: { celsius: { schema: { type: "number", minimum: -40, maximum: 125 }, unit: "Cel", path: "c" } }
      },
      {
        id: "status-sign", type: "display.sign", name: "Status sign", location: "bench", connection: "lab",
        capabilities: {
          show: {
            description: "Show one line of text on the bench's status sign", effect: "advisory", format: "input", agents: true,
            target: "lab/status-sign/text",
            input: { type: "object", properties: { text: { type: "string", minLength: 1, maxLength: 40 } }, required: ["text"], additionalProperties: false }
          }
        }
      },
      {
        id: "vent-fan", type: "equipment.fan", name: "Vent fan", location: "bench", connection: "lab",
        state: "lab/vent-fan/telemetry", timePath: "ts",
        properties: { rpm: { schema: { type: "integer", minimum: 0 }, unit: "/min" } },
        replies: "lab/vent-fan/replies",
        capabilities: {
          setSpeed: {
            description: "Set the vent fan's speed", effect: "actuation", agents: true, timeoutSeconds: 5,
            target: "lab/vent-fan/commands",
            input: { type: "object", properties: { rpm: { type: "integer", minimum: 0, maximum: 2400 } }, required: ["rpm"], additionalProperties: false },
            output: { type: "object", properties: { rpm: { type: "integer" } }, required: ["rpm"], additionalProperties: false }
          },
          stop: { description: "Stop the vent fan", effect: "actuation", timeoutSeconds: 5, target: "lab/vent-fan/commands", input: NONE }
        }
      }
    ]
  };
}

/** Which of the lab's capabilities get typed tools of their own (`physical.statussign.show` …), beside the generic ones. */
export const TYPED = (item) => item.capability !== undefined;
