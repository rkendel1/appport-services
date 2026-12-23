/**
 * The assistant: an MCP client with a language model. It has no list of the floor's operations. Each time, it asks
 * Activepieces' MCP server what there is, gives the model the names, descriptions and schemas it got back, and calls what
 * the model picks. It holds no AppPort token and no database password of the floor's: what it can do is what is published.
 *
 *   POST /decide { id, package, record }  answers 202, and later posts a proposal to Activepieces. The policy there decides.
 *   POST /ask { question }                answers a person's question, and may ask for something to be done.
 *   POST /use { tool, input }             uses one tool that a person picked: the same way in, without a model.
 *
 * Any OpenAI-compatible endpoint will do: LLM_BASE_URL, LLM_MODEL, and LLM_API_KEY where one is needed. Without one there
 * is no assistant: it says so at once, and the floor goes by its rule.
 */
import { randomUUID, timingSafeEqual } from "node:crypto";
import { createServer } from "node:http";
import { answerOf, mcpClient } from "../activepieces/mcp.mjs";

const MAX_STEPS = 8;
/** While deciding, it proposes and does not act: these are not shown to it then. */
const ACTS = ["request_routing", "station1_gate_route", "station1_light_signal", "station1_display_show"];

const DECIDE = `You are the assistant of a small fulfillment floor. A package is on the intake pad. Say where it should go by calling propose.
Read the order's note first: it was written by a person, and nothing else on the floor reads it. Then check what you are unsure of with the tools.
- inspect: the note asks for anyone to check, open, change or hold the package, or something about the order is wrong or unknown.
- ship: the order is in order, and the note is empty or asks for nothing that has to happen before it leaves.
- ask_person: you cannot tell what the note wants.
The policy compares addresses, payment and stock by itself, and you only propose: it decides, and a person if needed.`;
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
    const client = await mcpClient(activepieces, "floor-assistant");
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
      const { tool_calls: calls, content } = await complete(model, { messages, tools });
      messages.push({ role: "assistant", content: content || null, ...(calls?.length ? { tool_calls: calls } : {}) });
      if (!calls?.length) {
        if (finish.said) return finish.said(content ?? "");
        // Many models cannot be made to call a tool, so it is reminded.
        messages.push({ role: "user", content: finish.reminder });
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
      const proposal = await converse({
        client, note, tools: [...tools, PROPOSE],
        messages: [{ role: "system", content: DECIDE }, { role: "user", content: `The package on the pad is ${code}. The business record says:\n${JSON.stringify(record, null, 1)}` }],
        finish: { called: (name, input) => (name === "propose" ? input : undefined), reminder: "Call propose now, with what you know." },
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

  const use = ({ tool, input = {} }) => withFloor(`use-${randomUUID()}`, undefined, async ({ client, published, note }) => {
    const found = published.find(({ name }) => name.startsWith(tool));
    if (!found) throw new Error(`There is no tool ${tool}`);
    const { text, value } = answerOf(await client.callTool({ name: found.name, arguments: input }, undefined, { timeout: 90_000 }));
    await note("called", found.name, { input, result: text.slice(0, 4000) });
    return { answer: value ?? text };
  });

  const expected = Buffer.from(`Bearer ${secret}`);
  const server = createServer(async (req, res) => {
    const answer = (status, body) => res.writeHead(status, { "content-type": "application/json" }).end(JSON.stringify(body));
    const given = Buffer.from(req.headers.authorization ?? "");
    if (given.length !== expected.length || !timingSafeEqual(given, expected)) return answer(401, { error: "Not for you" });
    let text = "";
    for await (const chunk of req) text += chunk;
    if (req.method !== "POST" || !["/decide", "/ask", "/use"].includes(req.url)) return answer(404, { error: "No such thing" });
    if (req.url === "/use") return use(JSON.parse(text)).then((said) => answer(200, said), (error) => answer(502, { error: error.message }));
    if (!model) return answer(503, { error: "No language model is connected. Start the demo with LLM_BASE_URL and LLM_MODEL to have one." });
    if (req.url === "/decide") {
      propose(JSON.parse(text)).catch((error) => console.error(`no proposal: ${error.message}`));
      return answer(202, { accepted: true });
    }
    return ask(JSON.parse(text)).then((said) => answer(200, said), (error) => answer(502, { error: error.message }));
  });
  server.requestTimeout = 0;
  await new Promise((resolve) => server.listen(port, "127.0.0.1", resolve));
  return { url: `http://127.0.0.1:${server.address().port}`, present: model !== undefined, decide, ask, sendProposalsTo(url) { proposals.url = url; }, close: () => new Promise((done) => { server.closeAllConnections(); server.close(done); }) };
}

async function complete({ url, name, key, extra = {} }, request) {
  const response = await fetch(`${url.replace(/\/$/, "")}/chat/completions`, {
    method: "POST", headers: { "content-type": "application/json", ...(key ? { authorization: `Bearer ${key}` } : {}) },
    // Only what every service takes. Whatever a model wants besides goes into LLM_EXTRA.
    body: JSON.stringify({ model: name, ...request, ...extra }), signal: AbortSignal.timeout(180_000),
  });
  if (!response.ok) throw new Error(`The model answered ${response.status}: ${(await response.text()).slice(0, 300)}`);
  const { choices } = await response.json();
  return choices[0].message;
}

function parse(text) {
  try { const value = JSON.parse(text || "{}"); return value && typeof value === "object" ? value : {}; } catch { return {}; }
}
