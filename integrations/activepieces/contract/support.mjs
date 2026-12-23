/** A real AppPort application (`@appport/core`, `@appport/server` over HTTP) and the built piece, exactly as Activepieces loads it. */
import { createRequire } from "node:module";
import { resolve } from "node:path";
import { createApplication, defineCapability, defineEvent, MemoryExternalCallRecorder, MemoryEventLog, MemoryIdempotencyStore } from "@appport/core";
import { permissionAuthorizer } from "@appport/authorization";
import { AppPortError } from "@appport/protocol";
import { createServer } from "@appport/server";
import { serve } from "@appport/server/node";

if (!process.env.ACTIVEPIECES_PIECE) throw new Error("Set ACTIVEPIECES_PIECE to the built piece, e.g. <activepieces>/packages/pieces/community/appport");
export const { appport } = createRequire(import.meta.url)(resolve(process.env.ACTIVEPIECES_PIECE, "dist/src/index.js"));

const quiet = { debug() {}, info() {}, warn() {}, error() {} };
const TOKENS = { clerk: ["orders.read", "orders.write"], viewer: ["orders.read"], operator: ["orders.read", "gate.actuate"] };

export async function orders({ eventLog = new MemoryEventLog(), port = 0 } = {}) {
  const ran = [];
  const order = { type: "object", properties: { orderId: { type: "string", pattern: "^ord_[0-9]+$" } }, required: ["orderId"], additionalProperties: false };
  const application = createApplication({
    application: { id: "com.example.orders", name: "Orders", version: "1.0.0" }, logger: quiet,
    authorizer: permissionAuthorizer(), eventLog, reconciliation: true, idempotency: new MemoryIdempotencyStore(), effects: { recorder: new MemoryExternalCallRecorder() },
    events: [defineEvent({ name: "orders.held", version: 1, description: "An order was put on hold", authorization: ["orders.read"], payload: order })],
    capabilities: [
      defineCapability({ name: "orders.get", version: 1, description: "Look up an order", effect: "observation", authorization: ["orders.read"], input: order, output: { type: "object" }, handler: async ({ orderId }) => ({ orderId, status: "open" }) }),
      defineCapability({
        name: "orders.hold", version: 1, description: "Put an order on hold", effect: "consequential", idempotency: "supported", authorization: ["orders.write"], output: { type: "object" },
        input: {
          type: "object", required: ["orderId", "reason", "review"], additionalProperties: false,
          properties: {
            orderId: order.properties.orderId, reason: { type: "string", enum: ["damaged", "address"] }, notify: { type: "boolean" },
            review: { type: "object", properties: { by: { type: "string" }, days: { type: "integer", minimum: 1 } }, required: ["by"], additionalProperties: false },
            lines: { type: "array", items: { type: "object", properties: { sku: { type: "string" }, quantity: { type: "integer" } }, required: ["sku", "quantity"], additionalProperties: false } },
          },
        },
        handler: async (input, context) => { ran.push(input); await context.emit({ name: "orders.held", payload: { orderId: input.orderId } }); return { held: true, count: ran.length }; },
      }),
      defineCapability({
        name: "label.print", version: 1, description: "Print a label", effect: "consequential", idempotency: "supported", authorization: ["orders.write"], input: order, output: { type: "object" },
        handler: async ({ orderId }, context) => {
          if (context.idempotencyKey === undefined) throw new AppPortError("INVALID_INPUT", "An idempotency key is needed");
          ran.push(orderId);
          return { printed: ran.length };
        },
      }),
      defineCapability({
        name: "gate.open", version: 1, description: "Open the gate", effect: "consequential", authorization: ["gate.actuate"], timeoutMs: 400, output: { type: "object" },
        input: { type: "object", properties: { behave: { type: "string", enum: ["open", "vanish", "stick"] } }, required: ["behave"], additionalProperties: false },
        integration: { purpose: "Lets one package through", effects: [{ type: "physical.actuation", description: "The gate moves." }], approval: { required: true, approver: "shift lead" } },
        handler: async ({ behave }, context) => {
          ran.push(behave);
          await context.effect.begin();
          if (behave === "vanish") throw new Error("the controller went away");
          if (behave === "stick") await new Promise((r) => setTimeout(r, 1500));
          return { angle: 90 };
        },
      }),
    ],
  });
  const server = createServer({
    application,
    authenticate: ({ headers }) => {
      const id = /^Bearer (\w+)$/.exec(headers?.authorization ?? "")?.[1];
      if (!TOKENS[id]) return undefined;
      const principal = { id, type: "service" };
      return { principal, session: { id: `s_${id}`, applicationId: "com.example.orders", createdAt: new Date().toISOString(), principal, permissions: TOKENS[id] } };
    },
  });
  const running = await serve({ server, host: "127.0.0.1", port, websocket: false });
  return { application, ran, port: running.port, baseUrl: `http://127.0.0.1:${running.port}`, close: () => running.close() };
}

export const auth = (baseUrl, accessToken, webhookSecret) => ({ type: "CUSTOM_AUTH", props: { baseUrl, accessToken, webhookSecret } });
export const act = (name, connection, propsValue) => appport.actions()[name].run({ auth: connection, propsValue: { onFailure: "stop", ...propsValue }, run: { id: "run_1" }, step: { name: "step_1" } });
export function store() {
  const held = new Map();
  return { get: async (k) => held.get(k) ?? null, put: async (k, v) => (held.set(k, v), v), delete: async (k) => void held.delete(k) };
}
