/**
 * AuthBoundry for the plant: a real one (`@authboundry/local`), started beside the host with its state in `dir`.
 *
 * Each application is an agent of the plant there, with a credential of its own that this host holds for it, and every
 * permission is the plant manager's grant to that agent. An actuation is granted for one device and one operation: the
 * grant names `<resource>/<capability>`, and AuthBoundry refuses any other.
 */
import { randomBytes } from "node:crypto";
import { existsSync, mkdirSync, readFileSync, writeFileSync } from "node:fs";
import { join } from "node:path";
import { PHYSICAL_CAPABILITIES } from "@appport/physical";
import { startLocalAuthority } from "@authboundry/local";

export const HOST = "service:plant";
const MANAGER = "user:plant-manager";
const START = "integrations.providers.start";
const agentOf = (principal) => `agent:${principal.replace(/[^A-Za-z0-9._-]/g, ".")}`;

/** One secret file per thing this host must remember; a deployment keeps them in its own custody. */
function custody(dir) {
  mkdirSync(dir, { recursive: true, mode: 0o700 });
  const file = (name) => join(dir, name.replace(/[^A-Za-z0-9._-]/g, "."));
  return { get: (name) => (existsSync(file(name)) ? readFileSync(file(name), "utf8") : null), set: (name, value) => writeFileSync(file(name), value, { mode: 0o600 }) };
}

export async function startAuthority({ dir, clients, logger = { info() {}, warn() {} } }) {
  const secrets = custody(join(dir, "custody"));
  if (!secrets.get("admin")) secrets.set("admin", randomBytes(32).toString("hex"));
  const known = [HOST, ...Object.keys(clients)];
  const authority = await startLocalAuthority({
    dataDir: join(dir, "authority"), logger, adminSecret: secrets.get("admin"),
    application: { id: "plant", name: "Plant", capabilities: [START, ...PHYSICAL_CAPABILITIES.map((c) => c.options.name)].sort() },
    executor: { id: "agent:plant-host", name: "Plant host" },
    checkCredential: secrets.get("check"), agentCredential: secrets.get("executor"), onAgentCredential: (secret) => secrets.set("executor", secret),
    agents: known.map((id) => ({ id: agentOf(id), name: id, credential: secrets.get(id), onCredential: (secret) => secrets.set(id, secret) })),
  });
  if (authority.issuedCheckCredential) secrets.set("check", authority.checkCredential);
  if (authority.issuedAgentCredential) secrets.set("executor", authority.agentCredential);
  for (const agent of authority.registeredAgents) if (agent.issuedAgentCredential) secrets.set(known.find((id) => agentOf(id) === agent.id), agent.agentCredential);

  // The manager's grants, given once. One revoked later stays revoked: starting again does not give it back.
  if (!secrets.get("granted")) {
    await authority.ensurePrincipal(MANAGER);
    await authority.grant({ delegator: MANAGER, capabilities: [START], agent: agentOf(HOST) });
    for (const [id, { may, actuate }] of Object.entries(clients)) {
      await authority.grant({ delegator: MANAGER, capabilities: may, agent: agentOf(id) });
      for (const resourceId of actuate) await authority.grant({ delegator: MANAGER, capabilities: ["physical.actuate"], agent: agentOf(id), resourceId });
    }
    secrets.set("granted", new Date().toISOString());
  }

  /** One decision, now, for this application and this device. Nothing is cached. */
  const decide = async (principal, capability, input) => {
    const resource = typeof input?.resource === "string" ? { type: "physical", id: input.capability ? `${input.resource}/${input.capability}` : input.resource } : undefined;
    const { status, body } = await authority.check(capability, MANAGER, { agent: agentOf(principal), ...(resource ? { resource } : {}) });
    if (status !== 200 || typeof body.decision_id !== "string") throw new Error(`AuthBoundry did not decide (${status} ${body?.reason ?? ""})`);
    return { allowed: body.decision === "allow", id: body.decision_id, reason: body.reason };
  };

  return {
    decide,
    evidence: () => authority.evidence(),
    /** What the manager does to take an actuation back. */
    async revoke(principal, resourceId) {
      const found = (await authority.delegations(MANAGER, { agent: agentOf(principal) })).filter((g) => g.status === "active" && g.resourceId === resourceId);
      for (const g of found) await authority.revoke(g.id, { reason: "taken back by the plant manager" });
      return found.length;
    },
    grant: (principal, resourceId) => authority.grant({ delegator: MANAGER, capabilities: ["physical.actuate"], agent: agentOf(principal), resourceId }),
    /** The same authority, as AppPort Services asks it before each effect. */
    services: {
      async authorize(request) {
        const a = request.resource.attributes ?? {};
        const input = a["input.resource"] === undefined ? undefined : { resource: a["input.resource"], capability: a["input.capability"] };
        const d = await decide(request.subject.id, request.capability, input);
        const { capability, tenant_id, application_id, subject, resource } = request;
        return { decision_id: d.id, allowed: d.allowed, reason: d.reason, capability, tenant_id, application_id, subject, resource };
      },
    },
    close: () => authority.close(),
  };
}
