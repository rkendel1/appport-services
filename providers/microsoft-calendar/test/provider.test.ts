/**
 * Package tests: every behavior here is proven against the in-process Graph simulator (src/testing/simulator.ts), not
 * against Microsoft. They establish that the provider speaks Graph's documented contract as the simulator models it.
 */
import { test } from "node:test";
import assert from "node:assert/strict";
import { readFileSync } from "node:fs";
import { providerConformance } from "@appport/testing/providers";
import { providerIdempotencyOf, type ProviderCapabilityOptions } from "@appport/core";

import microsoftCalendar, {
  clientState, createMicrosoftCalendarProvider, microsoftCalendarSync, microsoftOAuthStrategy, normalizeNotifications, PERMISSIONS,
  toCalendarEventDraft, validationResponse, verifyClientState, verifyNotifications
} from "../src/index.js";
import { createMicrosoftCalendarHarness, GraphSimulator, MicrosoftCalendarCallError, simulatorConnection, simulatorTokens } from "../src/testing/index.js";

const SECRET = "whsec-microsoftcalendar-current-0123456789";
const PREVIOUS = "whsec-microsoftcalendar-previous-0123456789";
const ALL = [PERMISSIONS.offlineAccess, PERMISSIONS.readWrite];
const accept = async (_url: string, token: string) => ({ status: 200, body: token });

async function harness(scopes: readonly string[] = ALL, options: { grant?: readonly string[] } = {}) {
  const simulator = new GraphSimulator({ validator: accept });
  const tokens = await simulatorTokens(simulator, scopes, options.grant);
  const connection = simulatorConnection(simulator, tokens.access_token);
  const h = await createMicrosoftCalendarHarness({ connection });
  return { simulator, connection, h, tokens };
}

const at = (hour: number, day = 10) => ({ dateTime: `2026-12-${day}T${String(hour).padStart(2, "0")}:00:00`, timeZone: "UTC" });
const WINDOW = { startDateTime: "2026-12-01T00:00:00Z", endDateTime: "2026-12-31T00:00:00Z" };

async function rejects(promise: Promise<unknown>): Promise<MicrosoftCalendarCallError> {
  try {
    await promise;
  } catch (error) {
    assert.ok(error instanceof MicrosoftCalendarCallError, String(error));
    return error;
  }
  assert.fail("expected the call to fail");
}

function delivery(value: object[]): Uint8Array {
  return new TextEncoder().encode(JSON.stringify({ value }));
}

test("providerConformance: schemas, declarations, effect order, raw credential pass; webhook failures are exactly those a body-borne clientState cannot meet", async () => {
  const { simulator, h, tokens } = await harness();
  const created = await h.invoke("events.create", { calendarId: "default", reference: "seed", subject: "Seed", start: at(9), end: at(10) }, { idempotencyKey: "seed" });
  const sub = await h.invoke("subscriptions.create", { calendarId: "default", notificationUrl: "https://hooks.example/m", clientState: clientState(SECRET), expirationDateTime: new Date(Date.now() + 3_600_000).toISOString() }, { idempotencyKey: "seed-sub" });
  const now = new Date();
  const payload = JSON.stringify({ value: [{ subscriptionId: "sub-1", subscriptionExpirationDateTime: new Date(now.getTime() + 3_600_000).toISOString(), changeType: "updated", resourceData: { id: "e1" }, clientState: clientState(SECRET, "conformance-nonce-01") }] });
  const report = await providerConformance(microsoftCalendar, {
    config: {},
    samples: {
      "microsoftcalendar.calendars.list": {},
      "microsoftcalendar.calendars.get": { calendarId: "default" },
      "microsoftcalendar.events.list": { calendarId: "default", ...WINDOW },
      "microsoftcalendar.events.delta": { calendarId: "default", ...WINDOW },
      "microsoftcalendar.events.get": { eventId: created.id },
      "microsoftcalendar.events.create": { calendarId: "default", reference: "conformance", subject: "C", start: at(11), end: at(12) },
      "microsoftcalendar.events.update": { eventId: created.id, subject: "Renamed" },
      "microsoftcalendar.events.delete": { eventId: created.id },
      "microsoftcalendar.schedule.get": { schedules: [simulator.account], startDateTime: "2026-12-10T00:00:00", endDateTime: "2026-12-11T00:00:00" },
      "microsoftcalendar.subscriptions.create": { calendarId: "default", notificationUrl: "https://hooks.example/m", clientState: clientState(SECRET), expirationDateTime: new Date(Date.now() + 3_600_000).toISOString() },
      "microsoftcalendar.subscriptions.renew": { subscriptionId: sub.id, expirationDateTime: new Date(Date.now() + 7_200_000).toISOString() },
      "microsoftcalendar.subscriptions.delete": { subscriptionId: sub.id }
    },
    respond: (request) => simulator.fetch({ ...request, url: request.url.replace("https://graph.microsoft.com", simulator.origin), headers: { ...(request.headers ?? {}), authorization: `Bearer ${tokens.access_token}` } }),
    webhooks: {
      payload,
      // Graph authenticates a notification only by the clientState inside the body; there is no signature header and
      // no signed timestamp. The fixture's header is a placeholder the verifier ignores.
      sign: () => ({ "x-fixture-placeholder": "1" }),
      secrets: { current: SECRET, previous: PREVIOUS },
      signatureHeader: "x-fixture-placeholder",
      toleranceMs: 300_000,
      now
    }
  }).catch((error) => error.report);
  assert.deepEqual([...report.ran], ["schemas", "declarations", "effect-order", "raw-credential", "webhooks"]);
  // Recorded, not hidden: the conformance check models an HMAC header over body + timestamp. Graph's design differs:
  // the credential (clientState) is in the body, so a fixed body cannot be "re-signed" with the previous secret, a
  // signature header cannot be removed, and freshness is the subscription's expiration, not a signing time.
  // verifyNotifications' own tests below cover rotation, forgery, tampering and staleness the Graph way.
  assert.deepEqual(report.failures.map((f: { check: string; subject: string; message: string }) => `${f.check}:${f.subject}: ${f.message}`), [
    "webhooks:bad signature: accepted it; it must be refused (bad_signature)",
    "webhooks:tampered body: refused it as malformed; expected bad_signature",
    "webhooks:stale timestamp: accepted it; it must be refused (stale_timestamp)",
    "webhooks:missing header: accepted it; it must be refused (missing_header)"
  ]);
});

test("declarations: least-privilege delegated permissions per capability; every consequential operation requires an idempotency key and says why it is unverifiable", () => {
  const scopes: Record<string, string[]> = {};
  for (const capability of microsoftCalendar.capabilities) {
    const options = capability.options as ProviderCapabilityOptions<unknown, unknown, unknown>;
    const all = (options.attributes as { oauthScopes: string[] }).oauthScopes;
    scopes[options.name] = all;
    assert.ok(all.every((scope) => scope.startsWith("Calendars.")), `${options.name} asks only Calendars.* (no Mail, no User, no application permissions)`);
    if (options.effect !== "consequential") continue;
    assert.equal(providerIdempotencyOf(capability)?.required, true, options.name);
    assert.ok(typeof options.unverifiable === "string", `${options.name} says why it is unverifiable`);
  }
  const BASIC = [PERMISSIONS.readBasic, PERMISSIONS.read, PERMISSIONS.readWrite];
  const READ = [PERMISSIONS.read, PERMISSIONS.readWrite];
  const WRITE = [PERMISSIONS.readWrite];
  assert.deepEqual(scopes, {
    "microsoftcalendar.calendars.list": BASIC,
    "microsoftcalendar.calendars.get": BASIC,
    "microsoftcalendar.events.list": READ,
    "microsoftcalendar.events.delta": READ,
    "microsoftcalendar.events.get": READ,
    "microsoftcalendar.events.create": WRITE,
    "microsoftcalendar.events.update": WRITE,
    "microsoftcalendar.events.delete": WRITE,
    "microsoftcalendar.schedule.get": BASIC,
    "microsoftcalendar.subscriptions.create": READ,
    "microsoftcalendar.subscriptions.renew": READ,
    "microsoftcalendar.subscriptions.delete": READ
  });
  assert.deepEqual(microsoftCalendar.connections!.owners, ["person"]);
});

test("OAuth strategy: tenant-specific endpoints, PKCE, client_secret_post, no revocation endpoint; tenants are validated", () => {
  const common = microsoftOAuthStrategy();
  assert.equal(common.authorizeUrl, "https://login.microsoftonline.com/common/oauth2/v2.0/authorize");
  assert.equal(common.tokenUrl, "https://login.microsoftonline.com/common/oauth2/v2.0/token");
  assert.equal(common.pkce, true);
  assert.equal(common.clientAuthentication, "client_secret_post");
  assert.equal((common as { revokeUrl?: string }).revokeUrl, undefined);
  assert.equal(microsoftOAuthStrategy({ tenant: "contoso.onmicrosoft.com" }).tokenUrl, "https://login.microsoftonline.com/contoso.onmicrosoft.com/oauth2/v2.0/token");
  assert.equal(microsoftOAuthStrategy({ tenant: "8eaef023-2b34-4da1-9baa-8bc8c9d6a490" }).authorizeUrl, "https://login.microsoftonline.com/8eaef023-2b34-4da1-9baa-8bc8c9d6a490/oauth2/v2.0/authorize");
  assert.throws(() => microsoftOAuthStrategy({ tenant: "../evil" }), TypeError);
  assert.throws(() => microsoftOAuthStrategy({ tenant: "common/oauth2" }), TypeError);
  assert.equal(createMicrosoftCalendarProvider({ tenant: "consumers" }).connections!.strategies[0]!.label, "Microsoft account");
});

test("simulator OAuth: refresh rotates the refresh token, reports previously consented permissions, and fails after consent is removed", async () => {
  const simulator = new GraphSimulator({ previouslyConsented: ["User.Read"] });
  const first = await simulatorTokens(simulator, [PERMISSIONS.offlineAccess, PERMISSIONS.read]);
  assert.ok(first.refresh_token);
  assert.deepEqual(first.scope.split(" ").sort(), [PERMISSIONS.read, "User.Read"].sort(), "Entra reports earlier consent too");
  const refresh = (token: string) => simulator.fetch({ url: `${simulator.origin}/${simulator.tenant}/oauth2/v2.0/token`, method: "POST", body: new URLSearchParams({ grant_type: "refresh_token", refresh_token: token, client_id: simulator.clientId, client_secret: simulator.clientSecret }).toString() });
  const second = (await (await refresh(first.refresh_token!)).json()) as { refresh_token: string };
  assert.notEqual(second.refresh_token, first.refresh_token);
  assert.equal((await refresh(first.refresh_token!)).status, 400, "the spent refresh token no longer works");
  simulator.revokeConsent();
  const after = await refresh(second.refresh_token);
  assert.equal(after.status, 400);
  assert.equal(((await after.json()) as { error: string }).error, "invalid_grant");
  const noOffline = await simulatorTokens(simulator, [PERMISSIONS.read]);
  assert.equal(noOffline.refresh_token, undefined, "no refresh token without offline_access");
});

test("calendars: list (paged by nextLink), default, get", async () => {
  const { simulator, h } = await harness();
  for (let i = 0; i < 4; i += 1) simulator.addCalendar(`cal-${i}`, { name: `Calendar ${i}` });
  const first = await h.invoke("calendars.list", { top: 3 });
  assert.equal(first.items.length, 3);
  assert.ok(first.nextLink.startsWith("https://graph.microsoft.com/v1.0/"));
  const second = await h.invoke("calendars.list", { nextLink: first.nextLink });
  assert.equal(second.items.length, 2);
  assert.equal(second.nextLink, null);
  const def = await h.invoke("calendars.get", { calendarId: "default" });
  assert.equal(def.id, "cal-default");
  assert.equal(def.isDefaultCalendar, true);
  assert.equal((await h.invoke("calendars.get", { calendarId: "cal-2" })).name, "Calendar 2");
  assert.equal((await rejects(h.invoke("calendars.get", { calendarId: "nope" }))).code, "NOT_FOUND");
  assert.equal((await rejects(h.invoke("calendars.list", { nextLink: "https://evil.example/v1.0/me/calendars" }))).code, "INVALID_REQUEST", "a paging link outside Graph is refused");
});

test("events: create (transactionId dedupes a retried create under any key), calendarView window, get, update with If-Match, idempotent delete", async () => {
  const { simulator, h } = await harness();
  const input = { calendarId: "default", reference: "booking-42", subject: "Review", start: at(9), end: at(10), attendees: [{ address: "a@contoso.example" }, { address: "room@contoso.example", type: "resource" as const }] };
  const created = await h.invoke("events.create", input, { idempotencyKey: "k1" });
  const again = await h.invoke("events.create", input, { idempotencyKey: "k2" });
  assert.equal(again.id, created.id);
  assert.equal(simulator.events().length, 1);
  await h.invoke("events.create", { calendarId: "default", reference: "outside", subject: "Later", start: at(9, 28), end: at(10, 28) }, { idempotencyKey: "k3" });
  const view = await h.invoke("events.list", { calendarId: "default", startDateTime: "2026-12-10T00:00:00Z", endDateTime: "2026-12-11T00:00:00Z" });
  assert.deepEqual(view.items.map((e: { id: string }) => e.id), [created.id]);
  const got = await h.invoke("events.get", { eventId: created.id });
  assert.equal(got.subject, "Review");
  assert.deepEqual(got.attendees.map((a: { type: string }) => a.type), ["required", "resource"]);
  const updated = await h.invoke("events.update", { eventId: created.id, subject: "Review (moved)", ifMatch: got.etag }, { idempotencyKey: "u1" });
  assert.equal(updated.subject, "Review (moved)");
  const stale = await rejects(h.invoke("events.update", { eventId: created.id, subject: "Stale", ifMatch: got.etag }, { idempotencyKey: "u2" }));
  assert.equal(stale.code, "CONFLICT");
  assert.deepEqual(await h.invoke("events.delete", { eventId: created.id }, { idempotencyKey: "d1" }), { deleted: true, alreadyDeleted: false });
  assert.deepEqual(await h.invoke("events.delete", { eventId: created.id }, { idempotencyKey: "d2" }), { deleted: true, alreadyDeleted: true });
  assert.equal(await h.invoke("events.get", { eventId: created.id }), null);
  assert.equal((await rejects(h.invoke("events.create", input))).code, "INVALID_REQUEST", "a write without an idempotency key is refused before any request");
});

test("delta: a first round pages every event, a deltaLink answers only changes (removals included), an expired one is microsoftcalendar.GONE", async () => {
  const { simulator, h } = await harness();
  const ids: string[] = [];
  for (let i = 0; i < 5; i += 1) ids.push((await h.invoke("events.create", { calendarId: "default", reference: `r${i}`, subject: `E${i}`, start: at(8 + i), end: at(9 + i) }, { idempotencyKey: `c${i}` })).id);
  let page = await h.invoke("events.delta", { calendarId: "default", ...WINDOW, pageSize: 2 });
  const seen: string[] = [...page.items.map((e: { id: string }) => e.id)];
  while (page.nextLink) {
    page = await h.invoke("events.delta", { calendarId: "default", nextLink: page.nextLink, pageSize: 2 });
    seen.push(...page.items.map((e: { id: string }) => e.id));
  }
  assert.deepEqual(seen.sort(), [...ids].sort());
  assert.ok(page.deltaLink);
  simulator.externalChange("cal-default", { update: { id: ids[1]!, fields: { subject: "E1 edited" } } });
  simulator.externalChange("cal-default", { delete: ids[2]! });
  const changes = await h.invoke("events.delta", { calendarId: "default", deltaLink: page.deltaLink });
  assert.deepEqual(changes.items.map((e: { subject: string }) => e.subject), ["E1 edited"]);
  assert.deepEqual(changes.removed, [ids[2]]);
  const quiet = await h.invoke("events.delta", { calendarId: "default", deltaLink: changes.deltaLink });
  assert.deepEqual([quiet.items.length, quiet.removed.length], [0, 0]);
  simulator.expireDeltaTokens();
  assert.equal((await rejects(h.invoke("events.delta", { calendarId: "default", deltaLink: quiet.deltaLink }))).code, "microsoftcalendar.GONE");
  assert.equal((await rejects(h.invoke("events.delta", { calendarId: "default" }))).code, "INVALID_REQUEST", "a first round needs a window");
});

test("least privilege at Microsoft: a ReadBasic-only grant lists calendars and free/busy, but Graph refuses event bodies and writes (FORBIDDEN)", async () => {
  const { h } = await harness([PERMISSIONS.offlineAccess, PERMISSIONS.readBasic, PERMISSIONS.readWrite], { grant: [PERMISSIONS.readBasic] });
  assert.ok((await h.invoke("calendars.list", {})).items.length >= 1);
  const schedule = await h.invoke("schedule.get", { schedules: ["person@contoso.example"], startDateTime: "2026-12-10T00:00:00", endDateTime: "2026-12-11T00:00:00" });
  assert.equal(schedule.schedules.length, 1);
  assert.equal((await rejects(h.invoke("events.list", { calendarId: "default", ...WINDOW }))).code, "FORBIDDEN");
  const write = await rejects(h.invoke("events.create", { calendarId: "default", reference: "x", subject: "x", start: at(9), end: at(10) }, { idempotencyKey: "w" }));
  assert.equal(write.code, "FORBIDDEN");
});

test("Graph's error shapes: 429 and 503+Retry-After are RATE_LIMITED; a 5xx on a read is failed, a write's lost answer is an unknown outcome; 401 is UNAUTHORIZED", async () => {
  const { simulator, h } = await harness();
  simulator.throttle(1);
  const throttled = await rejects(h.invoke("calendars.list", {}));
  assert.equal(throttled.code, "RATE_LIMITED");
  simulator.failNext({ path: "/v1.0/me/calendars", status: 503, retryAfter: "3" });
  assert.equal((await rejects(h.invoke("calendars.list", {}))).code, "RATE_LIMITED");
  simulator.failNext({ path: "/v1.0/me/calendars", status: 500, code: "InternalServerError" });
  const readFailure = await rejects(h.invoke("calendars.list", {}));
  assert.notEqual(readFailure.details.reason, "EFFECT_OUTCOME_UNKNOWN");
  simulator.failNext({ path: "/v1.0/me/calendar/events", method: "POST", status: 502, afterApply: true });
  const lost = await rejects(h.invoke("events.create", { calendarId: "default", reference: "lost", subject: "Lost", start: at(9), end: at(10) }, { idempotencyKey: "lost-1" }));
  assert.equal(lost.details.reason, "EFFECT_OUTCOME_UNKNOWN");
  assert.equal(simulator.events().length, 1, "Graph applied it");
  // Resolution: re-send with the same reference; transactionId dedupes it.
  const settled = await h.invoke("events.create", { calendarId: "default", reference: "lost", subject: "Lost", start: at(9), end: at(10) }, { idempotencyKey: "lost-2" });
  assert.equal(settled.id, simulator.events()[0]!.id);
  assert.equal(simulator.events().length, 1);
  simulator.expireAccessTokens();
  assert.equal((await rejects(h.invoke("calendars.list", {}))).code, "UNAUTHORIZED");
});

test("free/busy: getSchedule answers busy intervals and a per-schedule error for an unknown mailbox", async () => {
  const { simulator, h } = await harness();
  await h.invoke("events.create", { calendarId: "default", reference: "busy", subject: "Busy", start: at(9), end: at(10) }, { idempotencyKey: "b" });
  const out = await h.invoke("schedule.get", { schedules: [simulator.account, "nobody@contoso.example"], startDateTime: "2026-12-10T00:00:00", endDateTime: "2026-12-11T00:00:00" });
  assert.equal(out.schedules[0].busy.length, 1);
  assert.equal(out.schedules[0].error, null);
  assert.equal(out.schedules[1].error, "ErrorMailRecipientNotFound");
});

test("subscriptions: Graph validates the endpoint first (an endpoint that does not echo the token refuses creation); renew; delete is idempotent", async () => {
  const { simulator, h } = await harness();
  const input = { calendarId: "default", notificationUrl: "https://hooks.example/m", clientState: clientState(SECRET), expirationDateTime: new Date(Date.now() + 3_600_000).toISOString() };
  simulator.validator = async () => ({ status: 200, body: "wrong" });
  assert.equal((await rejects(h.invoke("subscriptions.create", input, { idempotencyKey: "s0" }))).code, "INVALID_REQUEST");
  simulator.validator = accept;
  const sub = await h.invoke("subscriptions.create", input, { idempotencyKey: "s1" });
  assert.equal(sub.resource, "me/events");
  const later = new Date(Date.now() + 7_200_000).toISOString();
  const renewed = await h.invoke("subscriptions.renew", { subscriptionId: sub.id, expirationDateTime: later }, { idempotencyKey: "r1" });
  assert.equal(Date.parse(renewed.expirationDateTime), Date.parse(later));
  const tooLong = new Date(Date.now() + 5000 * 60_000).toISOString();
  assert.equal((await rejects(h.invoke("subscriptions.renew", { subscriptionId: sub.id, expirationDateTime: tooLong }, { idempotencyKey: "r2" }))).code, "INVALID_REQUEST");
  assert.deepEqual(await h.invoke("subscriptions.delete", { subscriptionId: sub.id }, { idempotencyKey: "x1" }), { deleted: true, alreadyDeleted: false });
  assert.deepEqual(await h.invoke("subscriptions.delete", { subscriptionId: sub.id }, { idempotencyKey: "x2" }), { deleted: true, alreadyDeleted: true });
  assert.equal((await rejects(h.invoke("subscriptions.renew", { subscriptionId: sub.id, expirationDateTime: later }, { idempotencyKey: "r3" }))).code, "NOT_FOUND");
});

test("notifications: clientState verifies with the current or previous secret; forgery, a missing clientState, all-expired deliveries and malformed bodies are refused", () => {
  const now = new Date("2026-12-10T12:00:00Z");
  const future = "2026-12-11T00:00:00Z";
  const change = (state: unknown, expiration = future) => ({ subscriptionId: "sub-1", subscriptionExpirationDateTime: expiration, changeType: "updated", resource: "Users/x/Events/e1", resourceData: { id: "e1" }, clientState: state });
  const current = verifyNotifications(delivery([change(clientState(SECRET))]), {}, [SECRET, PREVIOUS], now) as unknown as { id: string; type: string; payload: { notifications: { resourceId: string }[] } };
  assert.equal(current.type, "change");
  assert.equal(current.payload.notifications[0]!.resourceId, "e1");
  assert.ok(!("reason" in current));
  const rotated = verifyNotifications(delivery([change(clientState(PREVIOUS))]), {}, [SECRET, PREVIOUS], now);
  assert.ok(!("reason" in rotated), "a subscription made before rotation still verifies with the previous secret");
  const reason = (raw: Uint8Array, secrets = [SECRET]) => (verifyNotifications(raw, {}, secrets, now) as { reason?: string }).reason;
  assert.equal(reason(delivery([change(clientState("whsec-attacker-0123456789"))])), "bad_signature");
  assert.equal(reason(delivery([change(clientState(SECRET)), change("forged.clientstate")])), "bad_signature", "one bad notification refuses the batch");
  assert.equal(reason(delivery([change(undefined)])), "missing_header");
  assert.equal(reason(delivery([change(clientState(SECRET), "2026-12-10T11:00:00Z")])), "stale_timestamp");
  assert.equal(reason(delivery([{ ...change(clientState(SECRET)), changeType: "exploded" }])), "malformed");
  assert.equal(reason(new TextEncoder().encode("not json")), "malformed");
  assert.equal(reason(delivery([change(clientState(SECRET))]), []), "bad_signature", "no secret configured refuses everything");
  // The same delivery verifies to the same id (the host dedupes on it).
  assert.equal((verifyNotifications(delivery([change(clientState(SECRET, "fixed-nonce-000001"))]), {}, [SECRET], now) as { id: string }).id, (verifyNotifications(delivery([change(clientState(SECRET, "fixed-nonce-000001"))]), {}, [SECRET], now) as { id: string }).id);
  // Lifecycle notifications; normalize strips the clientState.
  const lifecycle = verifyNotifications(delivery([{ subscriptionId: "sub-1", subscriptionExpirationDateTime: future, lifecycleEvent: "reauthorizationRequired", clientState: clientState(SECRET) }]), {}, [SECRET], now) as never;
  const normalized = normalizeNotifications(lifecycle);
  assert.equal(normalized.type, "microsoftcalendar.notifications");
  assert.ok(!JSON.stringify(normalized.data).includes("clientState"));
  assert.ok(verifyClientState(clientState(SECRET), [PREVIOUS, SECRET]));
  assert.ok(!verifyClientState(`${clientState(SECRET)}x`, [SECRET]));
});

test("validation handshake: echoes a printable token as text/plain; anything else is not a validation request", () => {
  assert.deepEqual(validationResponse(new URLSearchParams({ validationToken: "Validation: Token <&>" })), { status: 200, contentType: "text/plain", body: "Validation: Token <&>" });
  assert.equal(validationResponse(new URLSearchParams()), null);
  assert.equal(validationResponse(new URLSearchParams({ validationToken: "" })), null);
  assert.equal(validationResponse(new URLSearchParams({ validationToken: "a\u0000b" })), null);
  assert.equal(validationResponse(new URLSearchParams({ validationToken: "x".repeat(1025) })), null);
});

test("sync adapter: normalizes timed, all-day, recurring and removed events; signals map; subscribe signs the clientState through the host's function", async () => {
  const { h } = await harness();
  await h.invoke("events.create", { calendarId: "default", reference: "timed", subject: "Timed", start: { dateTime: "2026-12-10T09:00:00", timeZone: "UTC" }, end: { dateTime: "2026-12-10T10:00:00", timeZone: "UTC" }, attendees: [{ address: "opt@contoso.example", type: "optional" }] }, { idempotencyKey: "t" });
  await h.invoke("events.create", { calendarId: "default", reference: "allday", subject: "Holiday", isAllDay: true, start: { dateTime: "2026-12-24T00:00:00", timeZone: "UTC" }, end: { dateTime: "2026-12-25T00:00:00", timeZone: "UTC" } }, { idempotencyKey: "a" });
  await h.invoke("events.create", {
    calendarId: "default", reference: "weekly", subject: "Standup", start: at(9, 14), end: at(10, 14),
    recurrence: { pattern: { type: "weekly", interval: 1, daysOfWeek: ["monday"] }, range: { type: "noEnd", startDate: "2026-12-14" } }
  }, { idempotencyKey: "w" });
  const spec = microsoftCalendarSync.changes({ calendarId: "default", window: { start: WINDOW.startDateTime, end: WINDOW.endDateTime } });
  const out = await h.invoke(spec.capability, spec.input);
  const page = microsoftCalendarSync.readChanges(out, "default");
  assert.ok(page.cursor && !page.page);
  const byTitle = new Map(page.events.map((e) => [e.title, e]));
  const timed = byTitle.get("Timed")!;
  assert.deepEqual(timed.start, { kind: "instant", instant: "2026-12-10T09:00:00.000Z", timeZone: "UTC" });
  assert.equal(timed.allDay, false);
  assert.deepEqual(timed.attendees.map((a) => [a.email, a.optional, a.response]), [["opt@contoso.example", true, "none"]]);
  const allDay = byTitle.get("Holiday")!;
  assert.deepEqual([allDay.start, allDay.end, allDay.allDay], [{ kind: "date", date: "2026-12-24" }, { kind: "date", date: "2026-12-25" }, true]);
  const series = byTitle.get("Standup")!;
  assert.equal(series.instanceKind, "series");
  assert.equal(series.recurrence!.format, "graph");
  assert.ok(series.version.startsWith("ck"));
  // A non-UTC answer is not guessed at: the time is null (the host projects UTC with Prefer: outlook.timezone).
  const raw = (await h.invoke("events.get", { eventId: timed.externalId })) as Parameters<typeof toCalendarEventDraft>[0];
  assert.equal(toCalendarEventDraft({ ...raw, start: { dateTime: "2026-12-10T09:00:00", timeZone: "Pacific Standard Time" } }, "default").start, null);
  const removed = microsoftCalendarSync.readChanges({ items: [], removed: ["gone-1"], nextLink: null, deltaLink: "https://graph.microsoft.com/v1.0/x" }, "default");
  assert.deepEqual([removed.events[0]!.externalId, removed.events[0]!.removed], ["gone-1", true]);
  const signals = microsoftCalendarSync.notifications({ payload: { notifications: [
    { subscriptionId: "a", kind: "change", changeType: "updated", lifecycleEvent: null, resourceId: "e", subscriptionExpirationDateTime: null, clientState: "c" },
    { subscriptionId: "a", kind: "lifecycle", changeType: null, lifecycleEvent: "missed", resourceId: null, subscriptionExpirationDateTime: null, clientState: "c" },
    { subscriptionId: "a", kind: "lifecycle", changeType: null, lifecycleEvent: "reauthorizationRequired", resourceId: null, subscriptionExpirationDateTime: null, clientState: "c" },
    { subscriptionId: "a", kind: "lifecycle", changeType: null, lifecycleEvent: "subscriptionRemoved", resourceId: null, subscriptionExpirationDateTime: null, clientState: "c" }
  ] } });
  assert.deepEqual(signals.map((s) => s.signal), ["changed", "missed", "reauthorization_required", "removed"]);
  const { createHmac } = await import("node:crypto");
  const sub = microsoftCalendarSync.subscribe({ calendarId: "default", address: "https://hooks.example/m", expiresAt: "2026-12-11T00:00:00.000Z", key: "k", nonce: "nonce-0123456789ab", sign: (m) => createHmac("sha256", SECRET).update(m).digest("base64url") });
  assert.equal(sub.clientState, clientState(SECRET, "nonce-0123456789ab"), "the adapter's construction equals clientState(secret, nonce)");
  assert.ok(verifyClientState(sub.clientState, [SECRET]));
});

test("the main entry never imports the simulator", () => {
  const source = readFileSync(new URL("../src/index.js", import.meta.url), "utf8");
  assert.ok(!/from\s+["'][^"']*testing/.test(source));
});
