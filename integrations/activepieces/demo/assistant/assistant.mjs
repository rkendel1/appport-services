/**
 * The assistant: an MCP client with a language model. It has no list of the floor's operations. Each time, it asks
 * Activepieces' MCP server what there is, gives the model the names, descriptions and schemas it got back, and calls what
 * the model picks. It holds no AppPort token and no database password of the floor's: what it can do is what is published.
 *
 *   POST /decide { id, package, record }  answers 202, and later posts a proposal to Activepieces. The policy there decides.
 *   POST /ask { question }                answers a person's question, and may ask for something to be done.
 *
 * Any OpenAI-compatible endpoint will do: LLM_BASE_URL, LLM_MODEL, and LLM_API_KEY where one is needed.
 */
import { randomUUID, timingSafeEqual } from "node:crypto";
import { createServer } from "node:http";
import { Client } from "@modelcontextprotocol/sdk/client/index.js";
import { StreamableHTTPClientTransport } from "@modelcontextprotocol/sdk/client/streamableHttp.js";

const MAX_STEPS = 8;
/** While deciding, it proposes and does not act: these are not shown to it then. */
const ACTS = ["request_routing", "station1_gate_route", "station1_light_signal", "station1_display_show"];

const DECIDE = `You are the assistant of a small fulfillment floor. A package is on the intake pad. Say where it should go by calling propose.
Check before you propose: look at the pad, and read what the business record says.
- ship: the order is in order, and the address on the label is the address the order ships to.
- inspect: something about the package or the order is wrong, unknown or contradictory. Say what.
- ask_person: nothing is wrong, but you cannot be sure.
You only propose. A policy and, if needed, a person decide.`;
const ANSWER = `You are the assistant of a small fulfillment floor, talking with the person who runs it. Use the tools to find out; never guess a status.
Ask for something to be done only when the person asks you to. If it is refused, say why, in the words you were given. Answer in one to three short plain sentences.`;
const PROPOSE = {
  type: "function", function: {
    name: "propose", description: "Your proposal for this package. Call it once, when you have checked.",
    parameters: { type: "object", properties: { decision: { type: "string", enum: ["ship", "inspect", "ask_person"] }, reason: { type: "string", description: "One sentence: what you saw that decides it" } }, required: ["decision", "reason"] },
  },
};

export async function startAssistant({ activepieces, database, model, secret, port = 0 }) {
  const proposals = { url: undefined };
  async function withFloor(session, about, use) {
    const note = (step, tool, detail) => database.query("insert into fulfillment.assistant_steps (session, package, step, tool, detail) values ($1, $2, $3, $4, $5)", [session, about ?? null, step, tool, JSON.stringify(detail)]);
    const { mcpServerUrl, mcpToken } = await activepieces.mcpAccess();
    const client = new Client({ name: "floor-assistant", version: "1.0.0" });
    await client.connect(new StreamableHTTPClientTransport(new URL(mcpServerUrl), { requestInit: { headers: { authorization: `Bearer ${mcpToken}` } } }));
    try {
      const { tools } = await client.listTools();
      // `ap_*` builds and edits flows. Someone who runs a floor does not need it, and neither does this.
      const published = tools.filter((tool) => !tool.name.startsWith("ap_"));
      await note("discovered", null, { tools: published.map(({ name, description }) => ({ name, description })), others: tools.length - published.length });
      return await use({ client, published, note });
    } finally { await client.close().catch(() => undefined); }
  }

  async function converse({ client, tools, note, messages, finish }) {
    for (let step = 0; step < MAX_STEPS; step++) {
      const { tool_calls: calls, content } = await complete(model, messages, tools);
      messages.push({ role: "assistant", content: content || null, ...(calls?.length ? { tool_calls: calls } : {}) });
      if (!calls?.length) {
        const done = await finish.said(content ?? "", messages);
        if (done !== undefined) return done;
        continue;
      }
      for (const call of calls) {
        const { name } = call.function;
        const input = parse(call.function.arguments);
        const own = finish.called?.(name, input);
        if (own !== undefined) return own;
        const result = tools.some((tool) => tool.function.name === name) ? await client.callTool({ name, arguments: input }, undefined, { timeout: 120_000 }).catch((error) => ({ isError: true, content: [{ type: "text", text: error.message }] })) : { isError: true, content: [{ type: "text", text: `There is no tool ${name}` }] };
        const text = result.content.map((part) => part.text ?? "").join("\n");
        await note("called", name, { input, failed: result.isError === true, result: text.slice(0, 4000) });
        messages.push({ role: "tool", tool_call_id: call.id, content: text.slice(0, 6000) });
      }
    }
    return undefined;
  }

  const asFunctions = (tools) => tools.map(({ name, description, inputSchema }) => ({ type: "function", function: { name, description, parameters: inputSchema } }));

  async function decide({ id, package: code, record }) {
    const session = `decide-${id}`;
    return withFloor(session, code, async ({ client, published, note }) => {
      const tools = asFunctions(published.filter((tool) => !ACTS.some((name) => tool.name.startsWith(name))));
      let reminded = false;
      const proposal = await converse({
        client, note, tools: [...tools, PROPOSE],
        messages: [{ role: "system", content: DECIDE }, { role: "user", content: `The package on the pad is ${code}. The business record says:\n${JSON.stringify(record, null, 1)}` }],
        finish: {
          called: (name, input) => (name === "propose" ? input : undefined),
          said: (_, messages) => { if (reminded) return null; reminded = true; messages.push({ role: "user", content: "Call propose now." }); return undefined; },
        },
      });
      await note("proposed", null, proposal ?? { decision: null, reason: "It gave no proposal" });
      return { ...(proposal ?? {}), session, model: model.name };
    });
  }

  /** Activepieces keeps its own clock for the package: a proposal that cannot be delivered is one that was never made. */
  async function propose(request) {
    const proposal = await decide(request);
    const body = JSON.stringify({ id: request.id, package: request.package, ...proposal });
    const response = await fetch(proposals.url, { method: "POST", headers: { authorization: `Bearer ${secret}`, "content-type": "application/json" }, body, signal: AbortSignal.timeout(20_000) });
    if (!response.ok) throw new Error(`Activepieces did not take the proposal for ${request.package}: ${response.status}`);
  }

  async function ask({ question }) {
    const session = `ask-${randomUUID()}`;
    return withFloor(session, undefined, async ({ client, published, note }) => {
      await note("asked", null, { question });
      const answer = await converse({ client, note, tools: asFunctions(published), messages: [{ role: "system", content: ANSWER }, { role: "user", content: question }], finish: { said: (text) => text } });
      await note("answered", null, { answer: answer ?? "I could not finish that." });
      return { answer: answer ?? "I could not finish that.", session, model: model.name };
    });
  }

  const expected = Buffer.from(`Bearer ${secret}`);
  const server = createServer(async (req, res) => {
    const answer = (status, body) => res.writeHead(status, { "content-type": "application/json" }).end(JSON.stringify(body));
    const given = Buffer.from(req.headers.authorization ?? "");
    if (given.length !== expected.length || !timingSafeEqual(given, expected)) return answer(401, { error: "Not for you" });
    let text = "";
    for await (const chunk of req) text += chunk;
    if (req.method !== "POST" || !["/decide", "/ask"].includes(req.url)) return answer(404, { error: "No such thing" });
    if (req.url === "/decide") {
      propose(JSON.parse(text)).catch((error) => console.error(`no proposal: ${error.message}`));
      return answer(202, { accepted: true });
    }
    return ask(JSON.parse(text)).then((said) => answer(200, said), (error) => answer(502, { error: error.message }));
  });
  server.requestTimeout = 0;
  await new Promise((resolve) => server.listen(port, "127.0.0.1", resolve));
  return { url: `http://127.0.0.1:${server.address().port}`, decide, ask, sendProposalsTo(url) { proposals.url = url; }, close: () => new Promise((done) => { server.closeAllConnections(); server.close(done); }) };
}

async function complete({ url, name, key, extra = {} }, messages, tools) {
  const response = await fetch(`${url.replace(/\/$/, "")}/chat/completions`, {
    method: "POST", headers: { "content-type": "application/json", ...(key ? { authorization: `Bearer ${key}` } : {}) },
    body: JSON.stringify({ model: name, messages, tools, temperature: 0, max_tokens: 500, ...extra }), signal: AbortSignal.timeout(180_000),
  });
  if (!response.ok) throw new Error(`The model answered ${response.status}: ${(await response.text()).slice(0, 300)}`);
  const { choices } = await response.json();
  return choices[0].message;
}

function parse(text) {
  try { const value = JSON.parse(text || "{}"); return value && typeof value === "object" ? value : {}; } catch { return {}; }
}
