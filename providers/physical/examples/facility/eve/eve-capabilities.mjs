// Copied unchanged from org-agent sdk/eve-capabilities.mjs (its README: "Copy it into your application"). Do not edit here.
// eve-capabilities: the application side of Organizational EVE's contract (docs/CAPABILITY-CONTRACT.md), for any
// JavaScript runtime with fetch and Web Crypto or node:crypto. No dependencies, no FeltKit, no AppPort library: plain
// HTTPS and JSON. It is the reference for every stack; a FeltKit application uses it the same way.
//
//   import { createConnection, createCapabilityHandler, manifest } from "./eve-capabilities.mjs";
//   const eve = createConnection({ orgEveUrl, token, grant });        // the credential an administrator issued
//   await eve.hello({ application: "Projects", version: "1.2.0" });  // check in; tells you when the credential expires
//   const handle = createCapabilityHandler({ connection: eve, capabilities: { "project.status.read": { version: 1, run } } });
//   // POST /eve/invoke  →  res.json(await handle(body))             // verify-before-run, done for you
//   await eve.proposeKnowledge({ kind: "fact", content: "…", ref: "projects:project/apollo" });
import { createHash, randomBytes, randomUUID } from "node:crypto";

export const CONTRACT = "eve-capabilities/1";

/** The contract's digest: sha256 over canonical JSON (object keys sorted, no whitespace, undefined members dropped). */
export function digest(value) {
  const canon = (v) => (Array.isArray(v) ? `[${v.map(canon).join(",")}]` : v && typeof v === "object" ? `{${Object.keys(v).sort().filter((k) => v[k] !== undefined).map((k) => `${JSON.stringify(k)}:${canon(v[k])}`).join(",")}}` : JSON.stringify(v ?? null));
  return `sha256:${createHash("sha256").update(canon(value)).digest("hex")}`;
}

/** A manifest as the contract requires it (§1), from your application and capabilities, and the events you offer ("Events"). */
export function manifest({ application, endpoint, capabilities, events }) {
  return { contract: CONTRACT, application, endpoint, auth: { scheme: "eve-verify/1" }, capabilities, ...(events?.length ? { events } : {}) };
}

/**
 * Revisions for conditional writes (§ Concurrency). A revision is an opaque token your application issues with each
 * change of a record: a counter (for ordering, readable by people) and random bits (so nobody can fabricate the next
 * one without reading the record). Compare and change in one atomic step in your store.
 */
export function nextRevision(previous) {
  const n = Number(String(previous ?? "0").split(".")[0]) || 0;
  return `${n + 1}.${randomBytes(6).toString("hex")}`;
}
/** The answer to a conditional write whose expected revision is not the record's current one. Nothing was changed. */
export function conflict({ revision, record, message }) {
  return { conflict: { revision, ...(record !== undefined ? { record } : {}), message: message ?? "The record changed since it was read; nothing was changed." } };
}

export class EveError extends Error {
  constructor(code, message) { super(message); this.code = code; }
}

/**
 * Your application's connection to an organization's EVE: the token and grant an administrator issued (Applications →
 * Connect, or Rotate). Each method is one AppPort request to `<orgEveUrl>/appport` as your application.
 */
export function createConnection({ orgEveUrl, token, grant, fetch: f = globalThis.fetch, requestPrefix = "app" }) {
  if (!orgEveUrl || !token || !grant) throw new EveError("NOT_CONNECTED", "orgEveUrl, token and grant are required: an administrator issues them when connecting your application.");
  const base = String(orgEveUrl).replace(/\/$/, "");
  /** One capability of the organization's EVE, as this application. Resolves to its output; rejects with EveError. */
  async function call(capability, input = {}) {
    const res = await f(`${base}/appport`, {
      method: "POST",
      headers: { "content-type": "application/json", authorization: `Bearer ${token}` },
      body: JSON.stringify({ protocol: "appport/1", type: "request", requestId: `${requestPrefix}_${randomUUID()}`, capability: { name: capability, version: 1 }, invocation: { grantRef: grant }, input }),
    });
    const body = await res.json().catch(() => null);
    if (body?.ok) return body.output;
    throw new EveError(String(body?.error?.details?.applicationCode || body?.error?.code || `HTTP_${res.status}`).replace(/^(app|feltkit)\./, ""), body?.error?.message ?? `The organization's EVE answered HTTP ${res.status}.`);
  }
  return {
    call,
    /** Check in: which organization and EVE you reached, your connection, and your credential's state and expiry. */
    hello: ({ application, url, version }) => call("eve.connections.hello", { application, ...(url ? { url } : {}), ...(version ? { version } : {}) }),
    /** Confirm an invocation before running it (eve-verify/1). The digest is computed here from the input you received. */
    verify: ({ invocationId, capability, input }) => call("eve.invocations.verify", { invocationId, capability, inputDigest: digest(input ?? {}) }),
    /** Propose what your records say to the memory your connection contributes to (contributor connections only). `corrects`: the id of a memory it corrects. */
    /** Confirm that the organization's EVE is asking about one of your invocations (attestation, §10). Learns only who asks. */
    confirmInquiry: ({ invocationId, inquiryId }) => call("eve.invocations.inquiry", { invocationId, inquiryId }),
    // `key` (optional): your idempotency key, so a retry is the same proposal; `references`: your own observation ids.
    proposeKnowledge: (proposal) => call("eve.knowledge.propose", proposal),
    /** Report what your records say now (organization-contributor connections): [{ record, subject, statement, key?, … }]. */
    observe: (observations) => call("eve.context.observe", { observations }),
    /** The organization's current, confirmed knowledge this connection may receive (optionally about a subject or matching a text). */
    readKnowledge: (query = {}) => call("eve.knowledge.read", query),
    /**
     * Deliver to a subscription the organization's EVE made with you ("Events"): kind "event" (with event and data),
     * "gap" (events were missed) or "terminated" (you ended it; error says why). deliveryId: yours, unique per
     * subscription; the same one again answers the first result. Rejects with EveError when refused (e.g. the
     * subscription ended: forget it).
     */
    deliver: ({ subscription, deliveryId, kind = "event", event, data, error }) => call("eve.events.deliver", { subscription, deliveryId: deliveryId ?? randomUUID(), kind, ...(event ? { event } : {}), ...(data !== undefined ? { data } : {}), ...(error ? { error } : {}) }),
  };
}

/** Each `executed` Map's journal (when the application passes none): kept with that Map, so handlers sharing it agree. */
const journals = new WeakMap();
const journalOf = (executed) => { let j = journals.get(executed); if (!j) { j = new Map(); journals.set(executed, j); } return j; };

/**
 * The invocation endpoint (§2, §3): give it the request body, send back what it returns (HTTP 200, JSON).
 *
 *   capabilities[id] = { version, available?: () => boolean, run(input, { constraints, invocation }) }
 *   run returns { output, evidence?: { ref } } when it did the work, { error: { code, message } } when it did not,
 *   or conflict({ revision, record }) when a conditional write found the record changed (nothing was changed).
 *   A conditional write's output includes the record's new `revision`.
 *
 * It refuses a body that isn't an invocation, a capability or version you don't offer, and a repeat of an invocation
 * it already ran (`executed`, a Map you may persist); it runs nothing the organization's EVE does not confirm, and gives
 * `run` the constraints EVE confirmed (actingFor, excludeClassifications: enforce them at your source).
 *
 * It also answers the organization's EVE asking what happened to one of its invocations (§10, attestation), from
 * `executed` and `journal` (a Map you may persist with it: invocations started and not finished, run without effect,
 * or closed because EVE was told they were not applied). An invocation it attested as not applied never runs later.
 * Keep both durable if your application must attest across restarts: a lost record is attested as "none", which the
 * organization's EVE does not accept for an invocation you confirmed (the outcome then stays unknown).
 */
export function createCapabilityHandler({ connection, capabilities, executed = new Map(), journal = journalOf(executed), onRefused }) {
  /** The answer to an inquiry (§10): only from this application's own records, never from the question. */
  async function attest(body) {
    const reply = (x) => ({ contract: CONTRACT, type: "attestation", invocationId: body.invocationId ?? null, inquiryId: body.inquiryId ?? null, ...x });
    if (typeof body.invocationId !== "string" || typeof body.inquiryId !== "string") return reply({ ok: false, error: { code: "INVALID_REQUEST", message: "An inquiry names invocationId and inquiryId." } });
    if (typeof connection.confirmInquiry !== "function") return reply({ ok: false, error: { code: "NOT_SUPPORTED", message: "This application's connection cannot confirm inquiries." } });
    let asked;
    try { asked = await connection.confirmInquiry({ invocationId: body.invocationId, inquiryId: body.inquiryId }); }
    catch (e) { return reply({ ok: false, error: { code: "UNAUTHORIZED", message: `The organization's EVE did not confirm this inquiry: ${e?.code ?? "refused"}.` } }); }
    const id = body.invocationId, org = asked.organization, observedAt = Date.now();
    const done = executed.get(id), noted = journal.get(id), rec = done ?? noted;
    // A record made for another organization is never disclosed, and is no evidence for this one.
    if (rec?.organization && rec.organization !== org) return reply({ ok: true, attestation: { organization: org, record: "none", outcome: "indeterminate", reason: "This invocation id belongs to a record of another organization here.", observedAt } });
    if (!rec || (noted?.state === "closed" && !noted.capability)) {
      // No record: it never ran here, and now it never will (closed before answering, so a late delivery is refused).
      if (!rec) journal.set(id, { state: "closed", organization: org, at: observedAt });
      return reply({ ok: true, attestation: { organization: org, record: "none", outcome: "not_applied", final: true, observedAt } });
    }
    const bound = { organization: rec.organization ?? org, record: "found", grant: rec.grant, capability: { id: rec.capability, version: rec.version }, inputDigest: digest(rec.input ?? {}), ...(rec.at ? { executedAt: rec.at } : {}), observedAt };
    if (done?.conflict) return reply({ ok: true, attestation: { ...bound, outcome: "not_applied", final: true, error: { code: "CONFLICT", message: String(done.conflict.message ?? "") }, ...(done.conflict.revision ? { revision: done.conflict.revision } : {}) } });
    if (done) return reply({ ok: true, attestation: { ...bound, outcome: "applied", ...(done.evidence?.ref ? { reference: done.evidence.ref } : {}), ...(typeof done.output?.revision === "string" ? { revision: done.output.revision } : {}), outputDigest: digest(done.output ?? null) } });
    if (noted.state === "started") return reply({ ok: true, attestation: { ...bound, outcome: "in_progress", observedAt } });
    if (noted.state === "refused") return reply({ ok: true, attestation: { ...bound, outcome: "not_applied", final: true, error: noted.error } });
    if (noted.state === "closed") return reply({ ok: true, attestation: { ...bound, outcome: "not_applied", final: true, error: { code: "CLOSED", message: "Delivered after the organization's EVE was told it was not applied; never run." } } });
    return reply({ ok: true, attestation: { ...bound, outcome: "indeterminate", reason: String(noted.reason ?? "its run did not finish") } });
  }

  return async function handle(body) {
    const answer = (x) => ({ contract: CONTRACT, invocationId: body?.invocationId ?? null, ...x });
    const refuse = (code, message) => { onRefused?.({ invocationId: body?.invocationId ?? null, capability: body?.capability?.id ?? null, code, message, at: Date.now() }); return answer({ ok: false, error: { code, message } }); };
    if (body?.contract === CONTRACT && body.type === "inquiry") return attest(body);
    if (body?.contract !== CONTRACT || typeof body.invocationId !== "string") return refuse("INVALID_REQUEST", `Not an ${CONTRACT} invocation.`);
    const id = body.capability?.id, version = body.capability?.version;
    const cap = capabilities[id];
    if (!cap || cap.version !== version) return refuse("NOT_FOUND", `This application offers no ${id}@${version}.`);
    if (cap.available && !cap.available()) return refuse("UNAVAILABLE", `${id} is unavailable.`);
    const blocked = (n) => Boolean(n) && n.state !== "refused"; // started, closed or indeterminate: never run (again)
    if (executed.has(body.invocationId) || blocked(journal.get(body.invocationId))) return answer({ ok: false, error: { code: "ALREADY_EXECUTED", message: "This invocation was executed already (or closed); it is never run twice." } });
    let confirmed;
    try { confirmed = await connection.verify({ invocationId: body.invocationId, capability: { id, version }, input: body.input ?? {} }); }
    catch (e) { return refuse("UNAUTHORIZED", `The organization's EVE did not confirm this invocation: ${e?.code ?? "refused"}.`); }
    const mine = { capability: id, version, input: body.input, organization: confirmed.organization, grant: confirmed.grant };
    // While it was being confirmed, an inquiry may have closed it (attested "not applied"): then it never runs.
    const meanwhile = journal.get(body.invocationId);
    if (executed.has(body.invocationId) || blocked(meanwhile)) {
      if (meanwhile?.state === "closed" && !meanwhile.capability) journal.set(body.invocationId, { ...meanwhile, ...mine });
      return answer({ ok: false, error: { code: "ALREADY_EXECUTED", message: "This invocation was closed before it ran; it is never run." } });
    }
    // Started, before anything runs (no await between the check above and this): an inquiry now sees it in progress.
    journal.set(body.invocationId, { state: "started", ...mine, at: Date.now() });
    let result;
    try { result = await cap.run(body.input ?? {}, { constraints: confirmed.constraints ?? null, invocation: confirmed }); }
    catch (e) { journal.set(body.invocationId, { state: "indeterminate", ...mine, reason: String(e?.message ?? e).slice(0, 200), at: Date.now() }); throw e; }
    // A conflict is an answer, not a failure: the invocation ran and correctly changed nothing. It is recorded as
    // executed, so a repeat of the same invocation is never run (and never applied) later.
    if (result?.conflict) {
      executed.set(body.invocationId, { ...mine, conflict: result.conflict, at: Date.now() });
      journal.delete(body.invocationId);
      return answer({ ok: false, error: { code: "CONFLICT", message: result.conflict.message, current: { revision: result.conflict.revision, ...(result.conflict.record !== undefined ? { record: result.conflict.record } : {}) } } });
    }
    if (result?.error) { journal.set(body.invocationId, { state: "refused", ...mine, error: { code: String(result.error.code ?? "FAILED"), message: String(result.error.message ?? "") }, at: Date.now() }); return answer({ ok: false, error: result.error }); }
    executed.set(body.invocationId, { ...mine, output: result.output, evidence: result.evidence, at: Date.now() });
    journal.delete(body.invocationId);
    return answer({ ok: true, output: result.output ?? null, ...(result.evidence ? { evidence: result.evidence } : {}) });
  };
}

// ── Events ("Events" in docs/CAPABILITY-CONTRACT.md): what the organization's EVE may subscribe to ──────────────────

/**
 * The two capabilities an application that offers events declares in its manifest: events.subscribe and
 * events.unsubscribe. An administrator authorizes them like any capability; EVE calls them through the same invocation
 * and verification as every other.
 */
export function eventCapabilities({ timeoutMs = 10000 } = {}) {
  return [
    {
      id: "events.subscribe", version: 1, title: "Subscribe to an event", effect: "write", scopes: ["events"], operation: "read", resource: { type: "subscription" }, classifications: [], enforces: ["actingFor"],
      concurrency: { revision: "none", reason: "creates a new subscription; changes no existing record" },
      description: "Start delivering one event (of this manifest's events) to the organization's EVE, for one subscription it names.",
      input: { type: "object", required: ["event", "input", "subscription", "expiresAt"], additionalProperties: false, properties: { event: { type: "string", maxLength: 120 }, input: { type: "object" }, subscription: { type: "string", maxLength: 120 }, expiresAt: { type: ["integer", "null"] } } },
      output: { type: "object", properties: { subscription: { type: "string" }, status: { type: "string" } } },
      availability: "available", timeoutMs,
    },
    {
      id: "events.unsubscribe", version: 1, title: "Stop delivering an event", effect: "write", scopes: ["events"], operation: "read", resource: { type: "subscription" }, classifications: [], enforces: ["actingFor"],
      concurrency: { revision: "none", reason: "ends one subscription; idempotent" },
      description: "Stop delivering to one subscription.",
      input: { type: "object", required: ["subscription"], additionalProperties: false, properties: { subscription: { type: "string", maxLength: 120 } } },
      output: { type: "object", properties: { subscription: { type: "string" }, status: { type: "string" } } },
      availability: "available", timeoutMs,
    },
  ];
}

/**
 * Your side of event subscriptions. `events[name] = { matches?(input, data) }`: which subscriptions an emitted event
 * reaches (default: every subscription to that event). Put `source.capabilities` in createCapabilityHandler's
 * capabilities, and call `emit` when something happens. `subscriptions` is yours to persist.
 *
 *   const source = createEventSource({ connection: eve, events: { "project.status_changed": { matches: (input, data) => input.project === data.project } } });
 *   createCapabilityHandler({ connection: eve, capabilities: { ...mine, ...source.capabilities } });
 *   await source.emit("project.status_changed", { project: "apollo", from: "on-track", to: "at-risk" });
 */
export function createEventSource({ connection, events, subscriptions = new Map(), now = () => Date.now() }) {
  const run = (fn) => ({ version: 1, run: fn });
  const live = (s) => s.expiresAt === null || s.expiresAt === undefined || s.expiresAt > now();
  /** Deliver to one subscription; a refusal saying it no longer exists or ended removes it here. */
  async function send(s, body) {
    try {
      return { subscription: s.id, ...(await connection().deliver({ subscription: s.id, ...body })) };
    } catch (e) {
      if (e?.code === "NOT_FOUND" || e?.code === "FAILED_PRECONDITION") subscriptions.delete(s.id);
      return { subscription: s.id, status: "refused", error: { code: e?.code ?? "FAILED", message: e?.message ?? String(e) } };
    }
  }
  return {
    subscriptions,
    capabilities: {
      "events.subscribe": run(({ event, input, subscription, expiresAt }, { invocation }) => {
        if (!events[event]) return { error: { code: "INVALID_INPUT", message: `No event ${event}.` } };
        subscriptions.set(subscription, { id: subscription, event, input: input ?? {}, expiresAt: expiresAt ?? null, organization: invocation?.organization ?? null, at: now() });
        return { output: { subscription, status: "active" }, evidence: { ref: `subscription/${subscription}` } };
      }),
      "events.unsubscribe": run(({ subscription }) => {
        subscriptions.delete(subscription);
        return { output: { subscription, status: "ended" }, evidence: { ref: `subscription/${subscription}` } };
      }),
    },
    /** Deliver an event to every live subscription it matches. Each gets its own deliveryId (or `deliveryId(s)`). */
    async emit(event, data, { deliveryId } = {}) {
      const out = [];
      for (const s of [...subscriptions.values()]) {
        if (s.event !== event) continue;
        if (!live(s)) { subscriptions.delete(s.id); continue; }
        if (events[event]?.matches && !events[event].matches(s.input, data)) continue;
        out.push(await send(s, { kind: "event", event, data, deliveryId: deliveryId ? deliveryId(s) : randomUUID() }));
      }
      return out;
    },
    /** Tell one subscription that events were missed. */
    gap: (id, data, deliveryId = randomUUID()) => (subscriptions.has(id) ? send(subscriptions.get(id), { kind: "gap", data, deliveryId }) : null),
    /** End one subscription from your side, saying why. */
    async terminate(id, error, deliveryId = randomUUID()) {
      const s = subscriptions.get(id);
      if (!s) return null;
      const r = await send(s, { kind: "terminated", error, deliveryId });
      subscriptions.delete(id);
      return r;
    },
  };
}
