/**
 * An AppPort provider served to MCP clients, Cua's among them. Every part is a published AppPort package used as
 * documented; this file only composes them:
 *
 *   @appport/physical   the provider (its capabilities, the agent rule, idempotency and outcomes)
 *   @appport/core       createApplication: validate → authorize → execute, approvals enforced, effects recorded
 *   @appport/authorization   who may call what (permissions), and approvals resolved at invocation
 *   @appport/mcp        the MCP projection over Streamable HTTP. No second MCP server, and no Cua code.
 *
 * Who calls is decided here, from the bearer token the MCP client sends, and never by the model: a token names a
 * session with a principal and its permissions. The broker's credential stays in this process.
 */
import { createServer } from "node:http";
import { createApplication, instantiateProvider, MemoryExternalCallRecorder, MemoryIdempotencyStore } from "@appport/core";
import { combineAuthorizers, delegatedAuthorityAuthorizer, MemoryDelegatedAuthority, permissionAuthorizer } from "@appport/authorization";
import { createMcpHandler } from "@appport/mcp";
import { errors } from "@appport/protocol";
import { typedPhysical } from "@appport/physical/typed";
import { lab, TYPED } from "./plant.mjs";

/** Actuation changes the physical world: this host requires an approval for it, whoever may otherwise call it. */
const needsApproval = (capability) => capability.name === "physical.actuate" || /^physical\.ventfan\./.test(capability.name);

/**
 * @param {object} options
 * @param {string} options.brokerUrl            the lab's MQTT broker
 * @param {string} options.brokerCredential     `username:password`, held here and nowhere else
 * @param {Record<string, {principal: object, permissions: string[]}>} options.tokens   bearer token → who that is
 * @param {number} [options.port]               0 for any free port
 */
export async function startHost({ brokerUrl, brokerCredential, tokens, port = 0, log = () => undefined }) {
  const config = lab({ brokerUrl });
  const { provider, events } = typedPhysical(config, { select: TYPED });
  const checked = provider.configuration.validate(config);
  if (!checked.ok) throw new Error(`lab configuration: ${JSON.stringify(checked.issues)}`);
  const instance = await provider.start({
    name: "physical", config: checked.value,
    credential: async (id) => (id === "connection-1" ? brokerCredential : null),
    log: { info: (m) => log("info", m), warn: (m) => log("warn", m), error: (m) => log("error", m) },
    signal: new AbortController().signal
  });

  const authority = new MemoryDelegatedAuthority();
  const recorder = new MemoryExternalCallRecorder();
  const capabilities = instantiateProvider(provider, instance, { name: "physical", recorder }).map((c) =>
    needsApproval(c) ? { ...c, integration: { ...c.integration, approval: { required: true, approver: "lab-operator" } } } : c
  );
  const application = createApplication({
    application: { id: "dev.appport.examples.lab", name: "Lab", version: "0.1.0" },
    capabilities, events,
    authorizer: combineAuthorizers([permissionAuthorizer(), delegatedAuthorityAuthorizer({ grants: authority, approvals: authority })]),
    idempotency: new MemoryIdempotencyStore(),
    enforceApprovals: true,
    effects: { recorder },
    reconciliation: true
  });

  const sessions = new Map(Object.entries(tokens).map(([token, who]) => [token, {
    id: `session-${who.principal.id}`, applicationId: "dev.appport.examples.lab", createdAt: new Date().toISOString(),
    principal: who.principal, permissions: who.permissions
  }]));
  const mcp = createMcpHandler(application, {
    async context({ headers }) {
      const header = headers["authorization"]?.toString() ?? "";
      if (!header) return undefined;
      const session = sessions.get(header.replace(/^Bearer\s+/i, ""));
      if (!session) throw errors.unauthorized("Unknown token");
      return { session, principal: session.principal };
    }
  });

  const server = createServer(async (req, res) => {
    if (req.url !== "/mcp") { res.writeHead(404).end(); return; }
    const chunks = [];
    for await (const chunk of req) chunks.push(chunk);
    const headers = new Headers();
    for (const [name, value] of Object.entries(req.headers)) if (value !== undefined) headers.set(name, Array.isArray(value) ? value.join(", ") : value);
    const request = new Request(`http://${req.headers.host ?? "localhost"}${req.url}`, { method: req.method, headers, ...(chunks.length ? { body: Buffer.concat(chunks) } : {}) });
    const response = await mcp(request);
    res.writeHead(response.status, Object.fromEntries(response.headers));
    res.end(Buffer.from(await response.arrayBuffer()));
  });
  await new Promise((resolve) => server.listen(port, "127.0.0.1", resolve));
  const url = `http://127.0.0.1:${server.address().port}/mcp`;
  return {
    url, application, authority, recorder,
    async close() {
      await new Promise((resolve) => server.close(resolve));
      await instance.close?.();
    }
  };
}
