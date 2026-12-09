/**
 * Package tests: every behavior here is proven against the in-process simulator (src/testing/simulator.ts), not
 * against Google. They establish that the provider speaks Google's documented contract as the simulator models it.
 */
import { test } from "node:test";
import assert from "node:assert/strict";
import { readFileSync } from "node:fs";
import { providerConformance } from "@appport/testing/providers";
import { getIntegration, lintIntegration } from "@appport/protocol";
import { providerIdempotencyOf, type ProviderCapabilityOptions } from "@appport/core";

import googleCalendar, { channelIdFor, channelToken, eventIdFor, googleCalendarSync, normalizePushNotification, SCOPES, verifyPushNotification } from "../src/index.js";
import { createGoogleCalendarHarness, GoogleCalendarCallError, GoogleSimulator, simulatorAccessToken, simulatorConnection } from "../src/testing/index.js";

const SECRET = "whsec-googlecalendar-current-0123456789";
const PREVIOUS = "whsec-googlecalendar-previous-0123456789";

async function harness(scopes: readonly string[] = [SCOPES.events, SCOPES.readonly]) {
  const simulator = new GoogleSimulator();
  const token = await simulatorAccessToken(simulator, scopes);
  const connection = simulatorConnection(simulator, token);
  const h = await createGoogleCalendarHarness({ connection });
  return { simulator, connection, h };
}

const timed = (hour: number) => ({ dateTime: `2026-12-10T${String(hour).padStart(2, "0")}:00:00Z` });

async function rejects(promise: Promise<unknown>): Promise<GoogleCalendarCallError> {
  try {
    await promise;
  } catch (error) {
    assert.ok(error instanceof GoogleCalendarCallError, String(error));
    return error;
  }
  assert.fail("expected the call to fail");
}

test("providerConformance: schemas, declarations, effect order, raw credential pass; webhooks fail only the tampered-body case, which Google push cannot meet", async () => {
  const { simulator, h } = await harness();
  const created = await h.invoke("events.create", { calendarId: "primary", reference: "seed", summary: "Seed", start: timed(9), end: timed(10) }, { idempotencyKey: "seed" });
  const watch = await h.invoke("events.watch", { calendarId: "primary", address: "https://hooks.example/gcal", channelToken: "t".repeat(43) }, { idempotencyKey: "seed-watch" });
  const token = await simulatorAccessToken(simulator, [SCOPES.events, SCOPES.readonly]);
  const now = new Date();
  const report = await providerConformance(googleCalendar, {
    config: {},
    samples: {
      "googlecalendar.calendars.list": {},
      "googlecalendar.events.list": { calendarId: "primary" },
      "googlecalendar.events.get": { calendarId: "primary", eventId: created.id },
      "googlecalendar.events.create": { calendarId: "primary", reference: "conformance", summary: "C", start: timed(11), end: timed(12) },
      "googlecalendar.events.update": { calendarId: "primary", eventId: created.id, summary: "Renamed" },
      "googlecalendar.events.delete": { calendarId: "primary", eventId: created.id },
      "googlecalendar.freebusy.query": { timeMin: timed(0).dateTime, timeMax: timed(23).dateTime, calendarIds: ["primary"] },
      "googlecalendar.events.watch": { calendarId: "primary", address: "https://hooks.example/gcal", channelToken: "u".repeat(43) },
      "googlecalendar.channels.stop": { channelId: watch.channelId, resourceId: watch.resourceId }
    },
    respond: (request) => simulator.fetch({ ...request, url: request.url.replace("https://www.googleapis.com", simulator.origin), headers: { ...(request.headers ?? {}), authorization: `Bearer ${token}` } }),
    webhooks: {
      payload: "",
      // Google sends no signature or timestamp. The channel expiration plays the timestamp's part: a notification
      // "signed" at `at` belongs to a channel expiring 5 minutes later.
      sign: (_raw, secret, at) => ({
        "x-goog-channel-id": "ap-conformance",
        "x-goog-channel-token": channelToken(secret, "ap-conformance"),
        "x-goog-channel-expiration": new Date(at.getTime() + 300_000).toUTCString(),
        "x-goog-resource-state": "exists",
        "x-goog-resource-id": "res-1",
        "x-goog-message-number": "2"
      }),
      secrets: { current: SECRET, previous: PREVIOUS },
      signatureHeader: "X-Goog-Channel-Token",
      toleranceMs: 300_000,
      now
    }
  }).catch((error) => error.report);
  assert.deepEqual([...report.ran], ["schemas", "declarations", "effect-order", "raw-credential", "webhooks"]);
  // The one deviation, recorded rather than hidden: Google push notifications have no body to sign, so a tampered
  // body cannot be detected. The body is never trusted (verify ignores it; notifications are sync hints only).
  assert.deepEqual(report.failures.map((f: { check: string; subject: string }) => `${f.check}:${f.subject}`), ["webhooks:tampered body"]);
});

test("declarations: least-privilege scopes per capability; every consequential operation requires an idempotency key and is verifiable or says why not", () => {
  const scopes: Record<string, unknown> = {};
  for (const capability of googleCalendar.capabilities) {
    const options = capability.options as ProviderCapabilityOptions<unknown, unknown, unknown>;
    scopes[options.name] = (options.attributes as { oauthScopes: string[] }).oauthScopes;
    if (options.effect !== "consequential") continue;
    assert.equal(providerIdempotencyOf(capability)?.required, true, options.name);
    assert.ok((options.integration?.verify?.length ?? 0) > 0 || typeof options.unverifiable === "string", options.name);
  }
  assert.deepEqual(scopes, {
    "googlecalendar.calendars.list": [SCOPES.readonly],
    "googlecalendar.events.list": [SCOPES.readonly, SCOPES.events],
    "googlecalendar.events.get": [SCOPES.readonly, SCOPES.events],
    "googlecalendar.events.create": [SCOPES.events],
    "googlecalendar.events.update": [SCOPES.events],
    "googlecalendar.events.delete": [SCOPES.events],
    "googlecalendar.freebusy.query": [SCOPES.readonly],
    "googlecalendar.events.watch": [SCOPES.readonly, SCOPES.events],
    "googlecalendar.channels.stop": [SCOPES.readonly, SCOPES.events]
  });
  const strategy = googleCalendar.connections!.strategies[0]!;
  assert.equal(strategy.kind, "oauth2");
  assert.deepEqual(googleCalendar.connections!.owners, ["person"]);
});

test("the manifest's state verification lints clean against the probe it names", async () => {
  const { h } = await harness();
  const descriptor = getIntegration(h.application.manifest() as never);
  assert.equal(descriptor?.capabilities["googlecalendar.events.create@1"]?.verify?.[0]?.id, "event-by-reference");
  const issues = lintIntegration(h.application.manifest() as never);
  assert.deepEqual(issues.filter((issue) => issue.level === "error"), []);
  // Warnings name exactly the writes that are unverifiable by design (each says why in `unverifiable`).
  assert.deepEqual(issues.map((issue) => issue.path).sort(), ["channels.stop", "events.delete", "events.update", "events.watch"].map((name) => `capabilities[googlecalendar.${name}@1].verify`));
});

test("create is idempotent by reference: the event id is derived from it, so a retry with any key yields one event", async () => {
  const { simulator, h } = await harness();
  const input = { calendarId: "primary", reference: "booking-42", summary: "Consultation", start: timed(9), end: timed(10), attendees: [{ email: "guest@example.com" }] };
  const first = await h.invoke("events.create", input, { idempotencyKey: "k1" });
  assert.equal(first.id, eventIdFor("primary", "booking-42"));
  assert.match(first.id, /^[a-v0-9]{5,1024}$/);
  const replay = await h.invoke("events.create", input, { idempotencyKey: "k1" });
  assert.deepEqual(replay, first);
  // A different key (e.g. a new process that lost its key): Google answers 409 and the existing event is returned.
  const second = await h.invoke("events.create", input, { idempotencyKey: "k2" });
  assert.equal(second.id, first.id);
  assert.equal(simulator.events(simulator.account).length, 1);
  assert.deepEqual(first.attendees, [{ email: "guest@example.com", displayName: null, responseStatus: null, optional: false, resource: false }]);
});

test("an idempotency key is required for every write, before any request", async () => {
  const { simulator, h } = await harness();
  const before = simulator.requests.length;
  const error = await rejects(h.invoke("events.create", { calendarId: "primary", reference: "r", summary: "x", start: timed(9), end: timed(10) }));
  assert.equal(error.code, "INVALID_REQUEST");
  assert.equal(simulator.requests.length, before);
});

test("an answer lost after Google created the event is an unknown outcome, settled by the state verification probe", async () => {
  const { simulator, h, connection } = await harness();
  simulator.failNext({ path: "/calendar/v3/calendars/primary/events", method: "POST", status: 503, afterApply: true });
  const input = { calendarId: "primary", reference: "lost-answer", summary: "Lost", start: timed(13), end: timed(14) };
  const error = await rejects(h.invoke("events.create", input, { idempotencyKey: "lost" }));
  assert.equal(error.details.providerError?.outcome, "unknown");
  // The same key is not re-sent blindly: core refuses to retry an unknown outcome.
  const again = await rejects(h.invoke("events.create", input, { idempotencyKey: "lost" }));
  assert.equal(again.code, "CONFLICT");
  assert.equal(again.details.reason, "EFFECT_OUTCOME_UNKNOWN");
  assert.equal(simulator.count((r) => r.method === "POST" && r.path.endsWith("/events")), 1);
  // The declared probe (events.get by reference) proves the event exists.
  const probe = await h.invoke("events.get", { calendarId: "primary", reference: "lost-answer" });
  assert.equal(probe.id, eventIdFor("primary", "lost-answer"));
  assert.equal(simulator.events(simulator.account).length, 1);
  assert.ok(connection.requests.every((r) => r.headers?.authorization?.startsWith("Bearer ")));
});

test("least privilege at Google: a read-only grant can read but Google refuses writes (FORBIDDEN, failed)", async () => {
  const { h } = await harness([SCOPES.readonly]);
  const calendars = await h.invoke("calendars.list", {});
  assert.equal(calendars.items[0].primary, true);
  const error = await rejects(h.invoke("events.create", { calendarId: "primary", reference: "r", summary: "x", start: timed(9), end: timed(10) }, { idempotencyKey: "ro" }));
  assert.equal(error.code, "FORBIDDEN");
  assert.equal(error.details.providerError?.outcome, "failed");
  assert.equal(error.details.providerError?.providerCode, "insufficientPermissions");
});

test("incremental sync: a sync token answers only changes (deletions included); an expired one is googlecalendar.GONE", async () => {
  const { simulator, h } = await harness();
  await h.invoke("events.create", { calendarId: "primary", reference: "a", summary: "A", start: timed(9), end: timed(10) }, { idempotencyKey: "a" });
  const full = await h.invoke("events.list", { calendarId: "primary" });
  assert.equal(full.items.length, 1);
  assert.ok(full.nextSyncToken);
  const b = await h.invoke("events.create", { calendarId: "primary", reference: "b", summary: "B", start: timed(11), end: timed(12) }, { idempotencyKey: "b" });
  await h.invoke("events.delete", { calendarId: "primary", eventId: eventIdFor("primary", "a") }, { idempotencyKey: "del-a" });
  const delta = await h.invoke("events.list", { calendarId: "primary", syncToken: full.nextSyncToken });
  assert.deepEqual(delta.items.map((e: { id: string; status: string }) => [e.id, e.status]).sort(), [[b.id, "confirmed"], [eventIdFor("primary", "a"), "cancelled"]].sort());
  simulator.expireSyncTokens();
  const gone = await rejects(h.invoke("events.list", { calendarId: "primary", syncToken: delta.nextSyncToken }));
  assert.equal(gone.code, "googlecalendar.GONE");
  const mixed = await rejects(h.invoke("events.list", { calendarId: "primary", syncToken: "st-0-1", timeMin: timed(1).dateTime }));
  assert.notEqual(mixed.code, "googlecalendar.GONE");
});

test("update honors If-Match (stale etag is CONFLICT); delete is idempotent (alreadyDeleted)", async () => {
  const { h } = await harness();
  const event = await h.invoke("events.create", { calendarId: "primary", reference: "u", summary: "Old", start: timed(9), end: timed(10) }, { idempotencyKey: "u" });
  const updated = await h.invoke("events.update", { calendarId: "primary", eventId: event.id, summary: "New", ifMatch: event.etag }, { idempotencyKey: "u1" });
  assert.equal(updated.summary, "New");
  const stale = await rejects(h.invoke("events.update", { calendarId: "primary", eventId: event.id, summary: "Newer", ifMatch: event.etag }, { idempotencyKey: "u2" }));
  assert.equal(stale.code, "CONFLICT");
  assert.deepEqual(await h.invoke("events.delete", { calendarId: "primary", eventId: event.id }, { idempotencyKey: "d1" }), { deleted: true, alreadyDeleted: false });
  assert.deepEqual(await h.invoke("events.delete", { calendarId: "primary", eventId: event.id }, { idempotencyKey: "d2" }), { deleted: true, alreadyDeleted: true });
  assert.equal(await h.invoke("events.get", { calendarId: "primary", eventId: "nosuchevent" }), null);
});

test("Google's error shapes: 403 rateLimitExceeded and 429 are RATE_LIMITED with Retry-After; a 5xx on a read is failed, on a write unknown", async () => {
  const { simulator, h } = await harness();
  simulator.failNext({ path: "/calendar/v3/users/me/calendarList", status: 403, reason: "rateLimitExceeded", retryAfter: "7" });
  const limited = await rejects(h.invoke("calendars.list", {}));
  assert.equal(limited.code, "RATE_LIMITED");
  assert.equal(limited.details.providerError?.retryable, true);
  assert.equal(limited.details.providerError?.retryAfterMs, 7000);
  simulator.failNext({ path: "/calendar/v3/users/me/calendarList", status: 429 });
  assert.equal((await rejects(h.invoke("calendars.list", {}))).code, "RATE_LIMITED");
  simulator.failNext({ path: "/calendar/v3/users/me/calendarList", status: 500 });
  const read = await rejects(h.invoke("calendars.list", {}));
  assert.equal(read.details.providerError?.outcome, "failed");
  simulator.failNext({ path: "/calendar/v3/calendars/primary/events", method: "POST", status: 500 });
  const write = await rejects(h.invoke("events.create", { calendarId: "primary", reference: "w", summary: "W", start: timed(9), end: timed(10) }, { idempotencyKey: "w" }));
  assert.equal(write.details.providerError?.outcome, "unknown");
});

test("free/busy answers busy intervals per calendar and per-calendar errors", async () => {
  const { h } = await harness();
  await h.invoke("events.create", { calendarId: "primary", reference: "busy", summary: "Busy", start: timed(9), end: timed(10) }, { idempotencyKey: "busy" });
  const answer = await h.invoke("freebusy.query", { timeMin: timed(0).dateTime, timeMax: timed(23).dateTime, calendarIds: ["primary", "missing@example.com"] });
  assert.deepEqual(answer.calendars[0].busy, [{ start: timed(9).dateTime, end: timed(10).dateTime }]);
  assert.deepEqual(answer.calendars[1].errors, ["notFound"]);
});

test("push channel: watch with an HMAC channel token; the notification verifies, rotation works, forgery and replay-after-expiry are refused", async () => {
  const { simulator, h } = await harness();
  const key = "watch-1";
  // The host computes the token from the inbound integration's signing secret and the channel id the watch will use.
  const { channelIdFor } = await import("../src/http.js");
  const channelId = channelIdFor("primary", key);
  const watch = await h.invoke("events.watch", { calendarId: "primary", address: "https://hooks.example/gcal", channelToken: channelToken(SECRET, channelId), ttlSeconds: 3600 }, { idempotencyKey: key });
  assert.equal(watch.channelId, channelId);
  assert.ok(watch.expiration);
  const now = new Date();
  const headers = simulator.notification(channelId, "exists", 2);
  const event = verifyPushNotification(new Uint8Array(), headers, [SECRET], now);
  assert.ok(!("refused" in event), JSON.stringify(event));
  assert.equal(event.id, `${channelId}:2`);
  assert.deepEqual(normalizePushNotification(event), { type: "googlecalendar.events.changed", data: { channelId, resourceId: watch.resourceId, resourceState: "exists", messageNumber: "2", channelExpiration: new Date(Math.floor(Date.parse(watch.expiration) / 1000) * 1000).toISOString() } });
  assert.equal(normalizePushNotification(verifyPushNotification(new Uint8Array(), simulator.notification(channelId, "sync", 1), [SECRET], now) as never).type, "googlecalendar.channel.synced");
  // Rotation: the secret that made the token is now the previous one.
  assert.ok(!("refused" in verifyPushNotification(new Uint8Array(), headers, ["whsec-new-secret-0123456789", SECRET], now)));
  // A token copied to another channel id is refused; so is a wrong secret.
  assert.equal((verifyPushNotification(new Uint8Array(), { ...headers, "x-goog-channel-id": "ap-other" }, [SECRET], now) as { reason: string }).reason, "bad_signature");
  assert.equal((verifyPushNotification(new Uint8Array(), headers, ["whsec-wrong-0123456789"], now) as { reason: string }).reason, "bad_signature");
  // After the channel expired, a delivery is a replay.
  assert.equal((verifyPushNotification(new Uint8Array(), headers, [SECRET], new Date(Date.parse(watch.expiration) + 1000)) as { reason: string }).reason, "stale_timestamp");
  const { ["x-goog-channel-token"]: _token, ...missing } = headers;
  assert.equal((verifyPushNotification(new Uint8Array(), missing, [SECRET], now) as { reason: string }).reason, "missing_header");
  assert.equal((verifyPushNotification(new Uint8Array(), { ...headers, "x-goog-resource-state": "bogus" }, [SECRET], now) as { reason: string }).reason, "malformed");
  assert.deepEqual(await h.invoke("channels.stop", { channelId, resourceId: watch.resourceId }, { idempotencyKey: "stop-1" }), { stopped: true });
  assert.equal(simulator.channel(channelId)?.stopped, true);
});

test("sync adapter: full then incremental rounds through events.list (cancelled = removed), timed/all-day/recurring normalization, watch token = channelToken", async () => {
  const { simulator, h } = await harness();
  const timedEvent = await h.invoke("events.create", { calendarId: "primary", reference: "t", summary: "Timed", start: { dateTime: "2026-12-10T10:00:00+01:00", timeZone: "Europe/Zurich" }, end: { dateTime: "2026-12-10T11:00:00+01:00", timeZone: "Europe/Zurich" } }, { idempotencyKey: "t" });
  await h.invoke("events.create", { calendarId: "primary", reference: "a", summary: "Holiday", start: { date: "2026-12-24" }, end: { date: "2026-12-25" } }, { idempotencyKey: "a" });
  await h.invoke("events.create", { calendarId: "primary", reference: "w", summary: "Standup", start: timed(9), end: timed(10), recurrence: ["RRULE:FREQ=WEEKLY;BYDAY=MO"] }, { idempotencyKey: "w" });
  const window = { start: "2026-12-01T00:00:00Z", end: "2026-12-31T00:00:00Z" };
  const full = googleCalendarSync.readChanges(await h.invoke(googleCalendarSync.changes({ calendarId: "primary", window }).capability.slice("googlecalendar.".length), googleCalendarSync.changes({ calendarId: "primary", window }).input), "primary");
  assert.ok(full.cursor);
  const byTitle = new Map(full.events.map((e) => [e.title, e]));
  assert.deepEqual(byTitle.get("Timed")!.start, { kind: "instant", instant: "2026-12-10T09:00:00.000Z", timeZone: "Europe/Zurich" });
  assert.deepEqual([byTitle.get("Holiday")!.start, byTitle.get("Holiday")!.allDay], [{ kind: "date", date: "2026-12-24" }, true]);
  assert.deepEqual([byTitle.get("Standup")!.instanceKind, byTitle.get("Standup")!.recurrence], ["series", { format: "rrule", rules: ["RRULE:FREQ=WEEKLY;BYDAY=MO"] }]);
  assert.ok(byTitle.get("Standup")!.iCalUid);
  await h.invoke("events.delete", { calendarId: "primary", eventId: timedEvent.id }, { idempotencyKey: "del" });
  const next = googleCalendarSync.changes({ calendarId: "primary", cursor: full.cursor!, window });
  assert.equal((next.input as { syncToken: string }).syncToken, full.cursor);
  const incremental = googleCalendarSync.readChanges(await h.invoke(next.capability, next.input), "primary");
  assert.deepEqual(incremental.events.map((e) => [e.externalId, e.removed]), [[timedEvent.id, true]]);
  const { createHmac } = await import("node:crypto");
  const spec = googleCalendarSync.subscribe({ calendarId: "primary", address: "https://hooks.example/g", ttlSeconds: 3600, key: "sub-key", sign: (m) => createHmac("sha256", SECRET).update(m).digest("base64url") });
  assert.equal(spec.clientState, channelToken(SECRET, channelIdFor("primary", "sub-key")));
  const watch = await h.invoke(spec.capability, spec.input, { idempotencyKey: spec.idempotencyKey! });
  const handle = googleCalendarSync.readSubscription(watch, { expiresAt: "x" });
  assert.equal(handle.externalId, channelIdFor("primary", "sub-key"));
  assert.ok(simulator.channel(handle.externalId));
  assert.deepEqual(googleCalendarSync.notifications({ payload: { channelId: handle.externalId, resourceState: "exists" } }), [{ externalId: handle.externalId, signal: "changed" }]);
  assert.deepEqual(googleCalendarSync.notifications({ payload: { channelId: handle.externalId, resourceState: "sync" } }), [{ externalId: handle.externalId, signal: "sync" }]);
  assert.equal("renew" in googleCalendarSync, false, "Google channels cannot be renewed: the host re-watches");
});

test("the main entry never imports the simulator", () => {
  const source = readFileSync(new URL("../src/index.js", import.meta.url), "utf8");
  assert.ok(!/from\s+["'][^"']*testing/.test(source));
});
