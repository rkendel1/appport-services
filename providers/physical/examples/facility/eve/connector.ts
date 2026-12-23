/**
 * This facility, as the organization's EVE sees it: the public contract `eve-capabilities/1`, served beside the
 * application. It holds the credential the organization's administrator issued, and calls the application as
 * `component:eve`, whose role reads, interprets and asks.
 *
 * Before anything runs, Org EVE confirms the invocation and for whom it is (createCapabilityHandler), and this facility
 * says whether that person may have it done here (feltkit/eve.ts). The model has no part in either.
 */
import type { IncomingMessage, ServerResponse } from "node:http";
import type { ComponentContext, ComponentDefinition } from "@feltdb/feltkit/server";
// @ts-ignore: plain JavaScript
import { createCapabilityHandler, createConnection, manifest } from "./eve-capabilities.mjs";

const VERSION = "0.1.0";
const text = (description: string, maxLength = 200) => ({ type: "string", minLength: 1, maxLength, description });
const obj = (properties: Record<string, unknown>, optional: string[] = []) => ({ type: "object", additionalProperties: false, required: Object.keys(properties).filter((k) => !optional.includes(k)), properties });
const asset = text("The asset's id, from facility.overview");
const evidence = { type: "array", minItems: 1, maxItems: 20, items: { type: "string", maxLength: 100 }, description: "Ids of the observations it rests on, from facility.history or a reading's `observation`" };

interface Capability { id: string; title: string; to: "read" | "request"; run: string; kind: "query" | "mutation"; operation: string; type: string; field?: string; description: string; input: Record<string, unknown>; args?: (input: any, from: { person: string; invocation: string }) => Record<string, unknown> }
const CAPABILITIES: Capability[] = [
  { id: "facility.overview", title: "Look over the facility", to: "read", run: "facility:overview", kind: "query", operation: "list", type: "facility", input: obj({}),
    description: "Every facility, room and machine with its last observed readings. `observed.standing` says what they are worth now: `current`, `stale`, or `unknown` (the values are the last known, and may not hold; `why` says why). `desired` is what is wanted, which is not what is." },
  { id: "facility.asset.read", title: "Look at one asset", to: "read", run: "facility:detail", kind: "query", operation: "read", type: "asset", field: "asset", input: obj({ asset }),
    description: "One asset: place, parts, observed state, what is wanted of it, the operations it offers with their input schemas (`agents: false`: no agent may do it by itself; you may still ask for it with facility.operation.request, and a person decides), what was asked of it and how that ended, issues, maintenance." },
  { id: "facility.history", title: "Read what was observed", to: "read", run: "facility:history", kind: "query", operation: "list", type: "asset", field: "asset", input: obj({ asset, type: text("Only this type, e.g. state.reported, alarm.raised, availability.changed"), limit: { type: "integer", minimum: 1, maximum: 100 } }, ["type", "limit"]),
    description: "What was observed of an asset, newest first: when it was so (`at`), when it was heard, and from where. Each `id` can be given as evidence." },
  { id: "facility.operation.read", title: "Follow an operation", to: "read", run: "operations:read", kind: "query", operation: "read", type: "operation", field: "operation", input: obj({ operation: text("The operation's id") }),
    description: "One operation and every step of it. Only `verified` means it was seen to come about. `executed` is the device's word; `unknown` means nobody knows, and it must not be asked for again without a person looking." },
  { id: "facility.interpret", title: "Record what you make of it", to: "request", run: "maintenance:interpret", kind: "mutation", operation: "create", type: "asset", field: "asset",
    input: obj({ asset, kind: { type: "string", enum: ["anomaly", "explanation", "recommendation", "assessment"] }, summary: text("What you conclude, and why", 2000), evidence }), args: (i, f) => ({ ...i, key: f.invocation, via: f.invocation, onBehalfOf: f.person }),
    description: "Keeps your reading of the observations beside them, as yours. It changes nothing about the asset. It must name the observations it rests on." },
  { id: "facility.maintenance.request", title: "Ask for maintenance", to: "request", run: "maintenance:request", kind: "mutation", operation: "create", type: "asset", field: "asset",
    input: obj({ asset, title: text("What is to be done"), detail: text("Why, and what to look at", 2000), evidence }, ["detail"]), args: (i, f) => ({ ...i, key: f.invocation, onBehalfOf: f.person }),
    description: "Opens a maintenance request for the people who look after the asset." },
  { id: "facility.operation.request", title: "Ask for equipment to do something", to: "request", run: "operations:request", kind: "mutation", operation: "create", type: "asset", field: "asset",
    input: obj({ asset, capability: text("One of the asset's capabilities"), input: { type: "object", description: "As the capability's input schema says" }, reason: text("Why, for the person who decides", 1000), evidence }), args: (i, f) => ({ ...i, key: f.invocation, via: f.invocation, onBehalfOf: f.person }),
    description: "Asks. Nothing moves until a person of the facility who may operate it agrees; it answers with the operation's id and `pending_approval`. Follow it with facility.operation.read." },
];

// What `defineComponent(start)` returns, written out: with FeltKit 0.6.13 importing it puts all of FeltKit's server in the
// artifact's component, which AppBoundry then cannot load.
export default { kind: "feltkit.component", start } satisfies ComponentDefinition;

async function start(ctx: ComponentContext) {
  const executed = new Map();
  let state: { state: "ready" | "unconfigured" | "degraded"; detail?: string } = { state: "unconfigured", detail: "Not connected to an organization's EVE." };
  const connection = async () => {
    const [orgEveUrl, token, grant] = await Promise.all([ctx.credential("org-eve-url"), ctx.credential("org-eve-token"), ctx.credential("org-eve-grant")]);
    return orgEveUrl && token && grant ? createConnection({ orgEveUrl, token, grant, requestPrefix: "facility" }) : null;
  };
  const origin = (req: IncomingMessage) => `${req.headers["x-forwarded-proto"] === "https" ? "https" : "http"}://${req.headers["x-forwarded-host"] ?? req.headers.host}`;

  const run = (c: Capability, invocation: string) => async (input: any, { constraints }: any) => {
    const who = constraints?.actingFor;
    if (who?.kind !== "person") return { error: { code: "FORBIDDEN", message: "This facility answers EVE only for a person." } };
    try {
      await ctx.call("eve:admit", { person: who.id, to: c.to });
      const output = await ctx.call(c.run, c.args ? c.args(input, { person: who.id, invocation }) : input);
      const of = input[c.field ?? ""] ?? "all";
      return { output: typeof output === "object" && output && !Array.isArray(output) ? output : { result: output }, evidence: { ref: `facility:${c.type}/${(output as any)?.operation && c.id === "facility.operation.request" ? (output as any).operation : of}` } };
    } catch (error) {
      const { code = "FAILED", message = "It could not be done." } = error as { code?: string; message?: string };
      return { error: { code, message } };
    }
  };

  return {
    async request(req: IncomingMessage, res: ServerResponse) {
      const send = (status: number, value: unknown) => void res.writeHead(status, { "content-type": "application/json", "cache-control": "no-store" }).end(JSON.stringify(value));
      const path = new URL(req.url ?? "/", "http://x").pathname;
      if (req.method === "GET" && path === "/eve/manifest.json") {
        return send(200, manifest({
          application: { id: "facility", name: "Facility Operations", version: VERSION }, endpoint: `${origin(req)}/eve/invoke`,
          capabilities: CAPABILITIES.map(({ id, title, to, operation, type, field, description, input }) => ({
            id, version: 1, title, description, effect: to === "read" ? "read" : "write", operation, resource: { type, ...(field ? { field } : {}) }, classifications: [], enforces: ["actingFor"], input, output: { type: "object" },
            ...(to === "read" ? {} : { concurrency: { revision: "none", reason: "adds a record; changes no existing one" } }),
          })),
        }));
      }
      if (req.method !== "POST" || path !== "/eve/invoke") return send(404, { error: "not found" });
      let raw = "";
      for await (const chunk of req) { raw += chunk; if (raw.length > 65_536) return send(413, { error: "too large" }); }
      let body: any = null;
      try { body = JSON.parse(raw); } catch { /* refused below, as not an invocation */ }
      const eve = await connection();
      if (!eve) return send(200, { contract: "eve-capabilities/1", invocationId: body?.invocationId ?? null, ok: false, error: { code: "UNAUTHORIZED", message: "This facility is not connected to an organization's EVE." } });
      const capabilities = Object.fromEntries(CAPABILITIES.map((c) => [c.id, { version: 1, run: run(c, String(body?.invocationId)) }]));
      return send(200, await createCapabilityHandler({ connection: eve, capabilities, executed, onRefused: (r: { code: string; capability: string }) => ctx.log.warn(`refused ${r.capability}: ${r.code}`) })(body));
    },
    async health() {
      if (state.state === "ready") return state;
      const eve = await connection();
      if (!eve) return state;
      try { await eve.hello({ application: "Facility Operations", version: VERSION }); state = { state: "ready" }; }
      catch (error) { return { state: "degraded" as const, detail: `The organization's EVE did not accept this facility's credential: ${(error as { code?: string }).code ?? "no answer"}` }; }
      return state;
    },
  };
}
