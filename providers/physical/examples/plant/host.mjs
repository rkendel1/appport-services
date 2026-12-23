/**
 * The plant's host: one process that holds the connection to the devices and offers them to applications over AppPort.
 *
 *   application ── AppPort, its own token ──► this host ── AuthBoundry decides ──► AppPort Services
 *                                                                                  └► @appport/physical ── MQTT or HTTP ──► pump
 *
 * An application is told of a device's state, and asks it to act. It never gets the broker's credential or its address,
 * and it is refused here, not by its own good behavior.
 *
 *   PLANT_URL=mqtt://127.0.0.1:1883 PLANT_LOGIN=provider:secret PLANT_DIR=./state node host.mjs
 *
 * prints each application's token once, on the first start.
 */
import { createHash, randomBytes, timingSafeEqual } from "node:crypto";
import { existsSync, mkdirSync, readFileSync, writeFileSync } from "node:fs";
import { join } from "node:path";
import { pathToFileURL } from "node:url";
import { AppPortError } from "@appport/protocol";
import { createApplication, defineCapability, outcomeUnknown } from "@appport/core";
import { PHYSICAL_CAPABILITIES, physical } from "@appport/physical";
import { invocationId } from "@appport/physical/invocation";
import { createServer } from "@appport/server";
import { serve } from "@appport/server/node";
import { createServices, isServiceAuthorityError } from "@appport/services";
import { HOST, startAuthority } from "./authority.mjs";
import { clients, plant } from "./config.mjs";

const PROVIDER_TENANT = "plant";
const REF = "credential-ref:devices";
const sha256 = (value) => createHash("sha256").update(value).digest();

/** Only hashes are kept. A token is shown when it is made, and never again. */
function tokens(dir) {
  const file = join(dir, "clients.json");
  const issued = {};
  if (!existsSync(file)) {
    for (const id of Object.keys(clients)) issued[id] = `plant_${randomBytes(24).toString("base64url")}`;
    writeFileSync(file, JSON.stringify(Object.fromEntries(Object.entries(issued).map(([id, t]) => [id, sha256(t).toString("hex")])), null, 2), { mode: 0o600 });
  }
  const held = Object.entries(JSON.parse(readFileSync(file, "utf8"))).map(([id, hash]) => [id, Buffer.from(hash, "hex")]);
  return { issued, whose: (token) => held.find(([, hash]) => timingSafeEqual(hash, sha256(token)))?.[0] };
}

const SAID = { "physical.UNAVAILABLE": "the connection to it is down", "physical.NOT_DELIVERED": "it did not get the command", "physical.REJECTED": "it refused the command" };

/** What Services answers, said in AppPort. That an outcome is unknown, and of which command, must survive this. */
function toAppPort(error, call) {
  if (!isServiceAuthorityError(error)) return error;
  const reason = error.details?.reason;
  if (reason === "effect_outcome_unknown") return outcomeUnknown(`${call.input.resource} was sent the command and nothing is known of what it did`, { invocationId: invocationId({ principalId: call.principalId, idempotencyKey: call.key, resource: call.input.resource, capability: call.input.capability }) });
  if (error.code === "DENIED") return new AppPortError("FORBIDDEN", error.message, { details: { reason: reason ?? "DENIED" } });
  // The provider's own answers keep their names (`physical.UNAVAILABLE`, `physical.REJECTED`): each says nothing was done.
  if (/^physical\.[A-Z_]+$/.test(reason ?? "")) return new AppPortError(reason, `${call.input?.resource ?? "The plant"}: ${SAID[reason] ?? error.message}`);
  if (["NOT_FOUND", "INVALID_INPUT", "RATE_LIMITED"].includes(reason)) return new AppPortError(reason, error.message);
  if (error.code === "INVALID_REQUEST") return new AppPortError("INVALID_INPUT", error.message);
  // Anything else says nothing about what was done, so it does not claim to.
  return new AppPortError("INTERNAL_ERROR", error.message);
}

export async function startPlant({ dir, url, login, port = 0, staleAfterSeconds, log = () => {} }) {
  mkdirSync(dir, { recursive: true, mode: 0o700 });
  const { issued, whose } = tokens(dir);
  const authority = await startAuthority({ dir, clients });
  const services = createServices({
    path: join(dir, "services"), application: "plant", authorizer: authority.services, servicePrincipal: { principalId: HOST },
    credentials: {
      async withSecret({ reference, context }, use) {
        if (!context.authorizationRef || `credential-ref:${reference.secretId}` !== REF) throw new Error("not a credential of this host");
        return use({ value: login, secretId: reference.secretId, version: 1 });
      },
    },
    integrations: {
      log: { info: log, warn: log, error: log },
      providers: [{ definition: physical, tenantId: PROVIDER_TENANT, config: plant(url, { staleAfterSeconds }), credentials: { "connection-1": REF } }],
    },
  });

  const application = createApplication({
    application: { id: "plant", name: "Plant", version: "1.0.0" }, mode: "production",
    // Asked before Services asks again at the effect: this is the decision the application's receipt names.
    authorizer: {
      name: "authboundry",
      async authorize({ capability, principal, input, requestId }) {
        if (capability.name.startsWith("appport.")) return { allowed: true };
        if (!principal) return { allowed: false, code: "UNAUTHORIZED" };
        const d = await authority.decide(principal.id, capability.name, input).catch((error) => { log(`request=${requestId} ${error.message}`); return null; });
        if (!d) return { allowed: false, code: "FORBIDDEN", reason: "The plant's authority could not be asked", refusal: "AUTHORITY_UNAVAILABLE" };
        if (!d.allowed) return { allowed: false, code: "FORBIDDEN", reason: `The plant does not let ${principal.id} do this (AuthBoundry decision ${d.id}: ${d.reason})`, refusal: "DENIED" };
        return { allowed: true, permissions: ["*"], decision: { decisionId: d.id, authorizer: "authboundry", capability, principalId: principal.id, decidedAt: new Date().toISOString() } };
      },
    },
    capabilities: PHYSICAL_CAPABILITIES.map(({ options: c }) => defineCapability({
      name: c.name, version: c.version, description: c.description, input: c.input, output: c.output, effect: c.effect, authorization: c.authorization,
      ...(c.idempotency ? { idempotency: "supported" } : {}),
      async handler(input, context) {
        const { id, attributes } = context.principal ?? context.session.principal;
        const principal = services.identify({ principalId: id, principalType: "service", tenantId: attributes.tenantId });
        const key = context.idempotencyKey;
        if (c.idempotency && !key) throw new AppPortError("INVALID_REQUEST", `${c.name} needs an idempotency key`);
        try {
          return await services.invoke(c.name, { input, requestId: context.requestId, ...(c.idempotency ? { idempotencyKey: key } : {}) }, { principal });
        } catch (error) { throw toAppPort(error, { principalId: id, key, input }); }
      },
    })),
  });
  const server = createServer({
    application,
    authenticate: ({ headers }) => {
      const id = whose(/^Bearer (\S+)$/.exec(headers?.authorization ?? "")?.[1] ?? "");
      return id ? { principal: { id, type: "service", attributes: { tenantId: clients[id].tenant } } } : undefined;
    },
  });
  await services.integrations.startProviders();
  const running = await serve({ server, host: "127.0.0.1", port, websocket: false });
  return {
    url: running.url, port: running.port, issued, authority, services,
    async close() { await running.close(); await services.integrations.close(); await services.apiKeys.close(); await authority.close(); },
  };
}

if (import.meta.url === pathToFileURL(process.argv[1] ?? "").href) {
  const need = (name) => process.env[name] ?? (console.error(`${name} is not set`), process.exit(64));
  const host = await startPlant({ dir: need("PLANT_DIR"), url: need("PLANT_URL"), login: need("PLANT_LOGIN"), port: Number(process.env.PORT ?? 4700), staleAfterSeconds: process.env.PLANT_STALE_SECONDS ? Number(process.env.PLANT_STALE_SECONDS) : undefined, log: (m) => console.log(m) });
  for (const [id, token] of Object.entries(host.issued)) console.log(`token for ${id}, shown once: ${token}`);
  console.log(`plant is at ${host.url}/appport`);
  for (const signal of ["SIGTERM", "SIGINT"]) process.once(signal, () => void host.close().then(() => process.exit(0)));
}
