/**
 * Package tests: every behavior here is proven against the in-process Slack simulator (src/testing/simulator.ts), not
 * against Slack. They establish that the provider speaks Slack's documented contract as the simulator models it.
 */
import { test } from "node:test";
import assert from "node:assert/strict";
import { providerConformance } from "@appport/testing/providers";
import { providerIdempotencyOf, type ProviderCapabilityOptions } from "@appport/core";

import slack, {
  classifySlackEvent, messageReference, parseSlackTokenResponse, SCOPES, slackOAuthProfile, slackOAuthStrategy, slackSignature, verifySlackRequest
} from "../src/index.js";
import { createSlackHarness, SlackCallError, SlackSimulator, simulatorConnection, simulatorInstall } from "../src/testing/index.js";

const SECRET = "slack-signing-current-0123456789";
const PREVIOUS = "slack-signing-previous-0123456789";
const T = "T0ACME";
const ALICE = "U0ALICE";
const BOT_SCOPES = [SCOPES.teamRead, SCOPES.channelsRead, SCOPES.channelsJoin, SCOPES.channelsHistory, SCOPES.chatWrite, SCOPES.usersRead, SCOPES.usersReadEmail, SCOPES.usersProfileRead];

function world(options: ConstructorParameters<typeof SlackSimulator>[0] = {}) {
  const simulator = new SlackSimulator({ signingSecret: SECRET, ...options });
  simulator.addWorkspace(T, { name: "Acme" });
  simulator.addUser(T, ALICE, { name: "Alice", email: "alice@acme.test" });
  simulator.addChannel(T, "C0GENERAL", { name: "general", members: [ALICE] });
  simulator.addChannel(T, "C0SECRET", { name: "secret", isPrivate: true, members: [ALICE] });
  return simulator;
}

async function bot(scopes: readonly string[] = BOT_SCOPES, simulator = world()) {
  const tokens = await simulatorInstall(simulator, { team: T, user: ALICE }, { bot: scopes });
  const h = await createSlackHarness({ connection: simulatorConnection(simulator, tokens.access_token) });
  return { simulator, tokens, h };
}

async function person(scopes: readonly string[], simulator = world()) {
  const tokens = await simulatorInstall(simulator, { team: T, user: ALICE }, { user: scopes });
  const h = await createSlackHarness({ connection: simulatorConnection(simulator, tokens.authed_user.access_token, { person: "p-alice" }) });
  return { simulator, tokens, h };
}

async function rejects(promise: Promise<unknown>): Promise<SlackCallError> {
  try {
    await promise;
  } catch (error) {
    assert.ok(error instanceof SlackCallError, String(error));
    return error;
  }
  assert.fail("expected the call to fail");
}

const enc = (value: string) => new TextEncoder().encode(value);

test("providerConformance: every check passes, including the signed-webhook check; the one recorded deviation is search on a bot connection", async () => {
  const { simulator, tokens, h } = await bot();
  await h.invoke("channels.join", { channel: "C0GENERAL" }, { idempotencyKey: "seed-join" });
  const sent = await h.invoke("messages.send", { channel: "C0GENERAL", text: "seed" }, { idempotencyKey: "seed" });
  const thread = await h.invoke("messages.send", { channel: "C0GENERAL", text: "thread" }, { idempotencyKey: "seed-thread" });
  const now = new Date();
  const payload = JSON.stringify({ type: "event_callback", team_id: T, api_app_id: simulator.appId, event_id: "Ev0CONFORM", event_time: Math.floor(now.getTime() / 1000), event: { type: "message", channel: "C0GENERAL", user: ALICE, text: "hi", ts: "1.000001" } });
  const report = await providerConformance(slack, {
    config: {},
    samples: {
      "slack.identity.get": {},
      "slack.workspace.get": {},
      "slack.channels.list": {},
      "slack.channels.get": { channel: "C0GENERAL" },
      "slack.channels.members": { channel: "C0GENERAL" },
      "slack.channels.join": { channel: "C0GENERAL" },
      "slack.messages.send": { channel: "C0GENERAL", text: "conformance" },
      "slack.messages.update": { channel: "C0GENERAL", ts: sent.ts, text: "edited" },
      "slack.messages.delete": { channel: "C0GENERAL", ts: sent.ts },
      "slack.messages.history": { channel: "C0GENERAL" },
      "slack.messages.replies": { channel: "C0GENERAL", threadTs: thread.ts },
      "slack.messages.search": { query: "seed" },
      "slack.users.get": { user: ALICE },
      "slack.users.lookup": { email: "alice@acme.test" },
      "slack.users.profile": { user: ALICE }
    },
    respond: (request) => simulator.fetch({ ...request, url: request.url.replace("https://slack.com", simulator.origin), headers: { ...(request.headers ?? {}), authorization: `Bearer ${tokens.access_token}` } }),
    webhooks: {
      payload,
      sign: (body: Uint8Array, secret: string, at: Date) => {
        const ts = String(Math.floor(at.getTime() / 1000));
        return { "content-type": "application/json", "x-slack-request-timestamp": ts, "x-slack-signature": slackSignature(secret, ts, body) };
      },
      secrets: { current: SECRET, previous: PREVIOUS },
      signatureHeader: "x-slack-signature",
      toleranceMs: 300_000,
      now
    }
  }).catch((error) => error.report);
  assert.deepEqual([...report.ran], ["schemas", "declarations", "effect-order", "raw-credential", "webhooks"]);
  // Recorded, not hidden: the conformance check runs every capability on an application-owned connection when the
  // provider supports one. slack.messages.search is person-only (Slack offers no search to bot tokens), so it is
  // refused there by design, before any request. Its person path is covered by the search test below.
  assert.deepEqual((report.failures ?? []).map((f: { check: string; subject: string }) => `${f.check}:${f.subject}`), ["setup:slack.messages.search (oauth2)"], JSON.stringify(report.failures));
  assert.match(report.failures[0].message, /user-token connection/);
});

test("declarations: every consequential capability requires an idempotency key and says how to verify; every Slack scope is narrow and declared", () => {
  for (const capability of slack.capabilities) {
    const options = capability.options as ProviderCapabilityOptions<any, any, any>;
    assert.match(options.name, /^slack\.[a-z]+\.[a-z]+$/);
    if (options.effect === "consequential") {
      assert.equal(providerIdempotencyOf(capability)?.required, true, options.name);
      assert.ok(typeof options.unverifiable === "string" && options.unverifiable.length > 20, options.name);
      assert.deepEqual(options.authorization, ["slack.write"]);
    } else assert.deepEqual(options.authorization, ["slack.read"]);
    const scopes = (options.attributes as { oauthScopes?: string[] } | undefined)?.oauthScopes ?? [];
    for (const scope of scopes) assert.ok(Object.values(SCOPES).includes(scope as never), `${options.name}: ${scope}`);
    // No broad scope (admin, *:write for reading, client) is ever declared.
    for (const scope of scopes) assert.doesNotMatch(scope, /^(admin|client|identify)/);
  }
  assert.equal(slack.capabilities.length, 15);
});

test("OAuth: workspace installation asks for bot scopes in `scope`, a person for user scopes in `user_scope`, comma-separated", () => {
  const profile = slackOAuthProfile();
  assert.deepEqual(profile.scopeParameters(["chat:write", "channels:read"], { ownerKind: "application" }), { scope: "chat:write,channels:read" });
  assert.deepEqual(profile.scopeParameters(["search:read"], { ownerKind: "person" }), { scope: "", user_scope: "search:read" });
  // A bot cannot hold search:read, a person cannot hold channels:join: those are not sent for that kind of connection.
  assert.deepEqual(profile.scopeParameters(["chat:write", "search:read", "channels:write"], { ownerKind: "application" }), { scope: "chat:write" });
  assert.deepEqual(profile.scopeParameters(["channels:join", "chat:write"], { ownerKind: "person" }), { scope: "", user_scope: "chat:write" });
  const strategy = slackOAuthStrategy();
  assert.equal(strategy.authorizeUrl, "https://slack.com/oauth/v2/authorize");
  assert.equal(strategy.tokenUrl, "https://slack.com/api/oauth.v2.access");
  assert.equal(profile.sharedGrants, true);
});

test("OAuth: the token response yields the bot token (workspace) or the user token (person), with the workspace as the account", async () => {
  const simulator = world();
  const both = await simulatorInstall(simulator, { team: T, user: ALICE }, { bot: [SCOPES.chatWrite], user: [SCOPES.searchRead] });
  const response = { status: 200, headers: {}, body: JSON.stringify(both) };
  const now = new Date("2026-12-09T10:00:00Z");
  const installation = parseSlackTokenResponse(response, { ownerKind: "application", grant: "authorization_code" }, now);
  assert.ok(installation.ok);
  assert.match(installation.tokens.accessToken, /^xoxb-/);
  assert.deepEqual(installation.tokens.scopes, [SCOPES.chatWrite]);
  assert.deepEqual(installation.account, { id: T, name: "Acme", attributes: { tokenType: "bot", appId: simulator.appId, botUserId: simulator.botUserId(T), installerUserId: ALICE } });
  const user = parseSlackTokenResponse(response, { ownerKind: "person", grant: "authorization_code" }, now);
  assert.ok(user.ok);
  assert.match(user.tokens.accessToken, /^xoxp-/);
  assert.deepEqual(user.tokens.scopes, [SCOPES.searchRead]);
  assert.deepEqual(user.account?.attributes, { tokenType: "user", appId: simulator.appId, userId: ALICE });

  // A person's grant read as an installation (no bot token) is malformed, never silently the user token.
  const onlyUser = await simulatorInstall(simulator, { team: T, user: ALICE }, { user: [SCOPES.searchRead] });
  const wrong = parseSlackTokenResponse({ status: 200, headers: {}, body: JSON.stringify(onlyUser) }, { ownerKind: "application", grant: "authorization_code" }, now);
  assert.deepEqual(wrong, { ok: false, kind: "malformed", error: "not_a_bot_token" });
});

test("OAuth: failures are HTTP 200 ok:false and are classified without echoing the body", () => {
  const now = new Date();
  const read = (body: object, status = 200, headers: Record<string, string> = {}) => parseSlackTokenResponse({ status, headers, body: JSON.stringify(body) }, { ownerKind: "application", grant: "authorization_code" }, now);
  assert.deepEqual(read({ ok: false, error: "invalid_code" }), { ok: false, kind: "rejected", error: "invalid_code" });
  assert.deepEqual(read({ ok: false, error: "bad_client_secret" }), { ok: false, kind: "client", error: "bad_client_secret" });
  assert.deepEqual(read({ ok: false, error: "ratelimited" }, 429, { "retry-after": "3" }), { ok: false, kind: "temporary", error: "rate_limited", retryAfterMs: 3000 });
  assert.deepEqual(read({ ok: false, error: "<script>" }), { ok: false, kind: "rejected", error: "unknown_error" });
  assert.deepEqual(read({ ok: true, access_token: "xoxb-1", token_type: "bot", scope: "chat:write", is_enterprise_install: true, enterprise: { id: "E0ORG" } }), { ok: false, kind: "malformed", error: "enterprise_install_unsupported" });
});

test("OAuth: token rotation answers expires_in and a refresh token; refreshing rotates both and the old access token stops working", async () => {
  const simulator = world({ tokenRotation: true });
  const tokens = await simulatorInstall(simulator, { team: T, user: ALICE }, { bot: [SCOPES.teamRead] });
  assert.equal(tokens.expires_in, 43_200);
  assert.match(tokens.refresh_token, /^xoxe-1-/);
  const refreshed = await (await simulator.fetch({ url: `${simulator.origin}/api/oauth.v2.access`, method: "POST", headers: { "content-type": "application/x-www-form-urlencoded" }, body: new URLSearchParams({ grant_type: "refresh_token", refresh_token: tokens.refresh_token, client_id: simulator.clientId, client_secret: simulator.clientSecret }).toString() })).json() as Record<string, any>;
  const parsed = parseSlackTokenResponse({ status: 200, headers: {}, body: JSON.stringify(refreshed) }, { ownerKind: "application", grant: "refresh_token" }, new Date());
  assert.ok(parsed.ok);
  assert.notEqual(parsed.tokens.accessToken, tokens.access_token);
  assert.ok(parsed.tokens.refreshToken && parsed.tokens.refreshToken !== tokens.refresh_token);
  const old = await createSlackHarness({ connection: simulatorConnection(simulator, tokens.access_token) });
  const error = await rejects(old.invoke("workspace.get", {}));
  assert.equal(error.code, "UNAUTHORIZED");
  assert.equal(error.details.reason, "credential_rejected", JSON.stringify(error.details));
  // The old refresh token is spent.
  const again = await (await simulator.fetch({ url: `${simulator.origin}/api/oauth.v2.access`, method: "POST", headers: { "content-type": "application/x-www-form-urlencoded" }, body: new URLSearchParams({ grant_type: "refresh_token", refresh_token: tokens.refresh_token, client_id: simulator.clientId, client_secret: simulator.clientSecret }).toString() })).json() as Record<string, any>;
  assert.deepEqual(again, { ok: false, error: "invalid_refresh_token" });
});

test("OAuth: revocation is auth.revoke with the token itself; Slack then sends tokens_revoked", async () => {
  const { simulator, tokens } = await bot();
  simulator.configureDelivery(async () => ({ status: 200 }), "https://app.example/slack/events");
  const profile = slackOAuthProfile({ origin: simulator.origin });
  const request = profile.revocation.request({ accessToken: tokens.access_token });
  assert.equal(request.url, `${simulator.origin}/api/auth.revoke`);
  const answer = await simulator.fetch(request);
  assert.equal(profile.revocation.succeeded({ status: answer.status, headers: {}, body: await answer.text() }), true);
  assert.equal(simulator.token(tokens.access_token)?.revoked, true);
  assert.deepEqual(simulator.pendingEvents().map((e) => e.type), ["tokens_revoked"]);
  // Revoking again: Slack says token_revoked, which is still a revoked grant.
  assert.equal(profile.revocation.succeeded({ status: 200, headers: {}, body: JSON.stringify({ ok: false, error: "token_revoked" }) }), true);
  assert.equal(profile.revocation.succeeded({ status: 200, headers: {}, body: JSON.stringify({ ok: false, error: "internal_error" }) }), false);
});

test("identity: a bot connection reports the bot; a user connection the person", async () => {
  const { simulator, h } = await bot();
  assert.deepEqual(await h.invoke("identity.get", {}), { teamId: T, team: "Acme", userId: simulator.botUserId(T), botId: "B0ACME", url: "https://t0acme.slack.com/", enterpriseId: null, tokenKind: "bot" });
  const p = await person([SCOPES.searchRead], simulator);
  const me = await p.h.invoke("identity.get", {});
  assert.equal(me.userId, ALICE);
  assert.equal(me.tokenKind, "user");
  assert.deepEqual(await h.invoke("workspace.get", {}), { id: T, name: "Acme", domain: "t0acme", emailDomain: "example.test", enterpriseId: null });
});

test("channels: list (public only unless the type's scope is granted), get, members, join (idempotent)", async () => {
  const { simulator, h } = await bot();
  const list = await h.invoke("channels.list", {});
  assert.deepEqual(list.items.map((c: { id: string }) => c.id), ["C0GENERAL"]);
  assert.equal(list.items[0].isMember, false);
  // Private channels need groups:read, which this installation was not granted: Slack refuses, naming the scope.
  const refused = await rejects(h.invoke("channels.list", { types: ["private_channel"] }));
  assert.equal(refused.code, "FORBIDDEN");
  const joined = await h.invoke("channels.join", { channel: "C0GENERAL" }, { idempotencyKey: "j1" });
  assert.equal(joined.alreadyMember, false);
  assert.equal(joined.channel.isMember, true);
  const again = await h.invoke("channels.join", { channel: "C0GENERAL" }, { idempotencyKey: "j2" });
  assert.equal(again.alreadyMember, true);
  assert.ok(simulator.isMember(T, "C0GENERAL", simulator.botUserId(T)));
  assert.deepEqual((await h.invoke("channels.members", { channel: "C0GENERAL" })).members.sort(), [ALICE, simulator.botUserId(T)].sort());
  assert.equal((await h.invoke("channels.get", { channel: "C0GENERAL" })).memberCount, 2);
  // A private channel the bot was not invited to is invisible to it.
  assert.equal((await rejects(h.invoke("channels.get", { channel: "C0SECRET" }))).code, "NOT_FOUND");
});

test("messages: send carries the idempotency reference in metadata; replies, history, replies thread, update and delete", async () => {
  const { simulator, h } = await bot();
  // Not a member yet: Slack refuses (no silent join).
  assert.equal((await rejects(h.invoke("messages.send", { channel: "C0GENERAL", text: "hi" }, { idempotencyKey: "m0" }))).code, "FORBIDDEN");
  await h.invoke("channels.join", { channel: "C0GENERAL" }, { idempotencyKey: "j" });
  const sent = await h.invoke("messages.send", { channel: "C0GENERAL", text: "Deploy starting" }, { idempotencyKey: "m1" });
  assert.equal(sent.reference, messageReference("m1"));
  const reply = await h.invoke("messages.send", { channel: "C0GENERAL", text: "step 1 done", threadTs: sent.ts }, { idempotencyKey: "m2" });
  assert.equal(reply.threadTs, sent.ts);
  const history = await h.invoke("messages.history", { channel: "C0GENERAL", includeMetadata: true });
  assert.equal(history.messages.length, 1, "thread replies are not in channel history");
  assert.deepEqual(history.messages[0].metadata, { eventType: "appport_message", payload: { reference: sent.reference } });
  assert.equal(history.messages[0].replyCount, 1);
  assert.equal((await h.invoke("messages.history", { channel: "C0GENERAL" })).messages[0].metadata, null);
  const thread = await h.invoke("messages.replies", { channel: "C0GENERAL", threadTs: sent.ts });
  assert.deepEqual(thread.messages.map((m: { text: string }) => m.text), ["Deploy starting", "step 1 done"]);
  const updated = await h.invoke("messages.update", { channel: "C0GENERAL", ts: sent.ts, text: "Deploy finished" }, { idempotencyKey: "u1" });
  assert.equal(updated.text, "Deploy finished");
  assert.deepEqual(await h.invoke("messages.delete", { channel: "C0GENERAL", ts: reply.ts }, { idempotencyKey: "d1" }), { deleted: true, alreadyDeleted: false });
  assert.deepEqual(await h.invoke("messages.delete", { channel: "C0GENERAL", ts: reply.ts }, { idempotencyKey: "d2" }), { deleted: true, alreadyDeleted: true });
  // Someone else's message cannot be edited by the bot.
  const theirs = simulator.externalMessage(T, "C0GENERAL", ALICE, "mine");
  assert.equal((await rejects(h.invoke("messages.update", { channel: "C0GENERAL", ts: theirs.ts, text: "x" }, { idempotencyKey: "u2" }))).code, "FORBIDDEN");
  assert.equal((await rejects(h.invoke("messages.send", { channel: "C0GENERAL", text: "no key" }))).code, "INVALID_REQUEST");
});

test("search: refused on a workspace (bot) connection before any request; a person with search:read searches what they can see", async () => {
  const { simulator, h } = await bot();
  const before = simulator.requests.length;
  const refused = await rejects(h.invoke("messages.search", { query: "deploy" }));
  assert.equal(refused.code, "FORBIDDEN");
  assert.equal(simulator.requests.length, before, "no request was made");
  simulator.externalMessage(T, "C0SECRET", ALICE, "deploy secret plan");
  simulator.externalMessage(T, "C0GENERAL", ALICE, "deploy at noon");
  const p = await person([SCOPES.searchRead], simulator);
  const found = await p.h.invoke("messages.search", { query: "DEPLOY" });
  assert.equal(found.total, 2);
  assert.ok(found.matches.every((m: { permalink: string }) => m.permalink.startsWith("https://t0acme.slack.com/archives/")));
});

test("users: info (email only with users:read.email), lookup by email, profile", async () => {
  const { h } = await bot();
  const alice = await h.invoke("users.get", { user: ALICE });
  assert.equal(alice.email, "alice@acme.test");
  assert.equal((await h.invoke("users.lookup", { email: "alice@acme.test" })).id, ALICE);
  assert.equal((await rejects(h.invoke("users.lookup", { email: "nobody@acme.test" }))).code, "NOT_FOUND");
  assert.equal((await h.invoke("users.profile", { user: ALICE })).realName, "Alice");
  const narrow = await bot([SCOPES.usersRead]);
  assert.equal((await narrow.h.invoke("users.get", { user: ALICE })).email, null);
});

test("errors: rate limit (429 + Retry-After), transient failure, lost answer on send (unknown outcome), revoked token", async () => {
  const { simulator, h, tokens } = await bot();
  await h.invoke("channels.join", { channel: "C0GENERAL" }, { idempotencyKey: "j" });
  simulator.throttle(1);
  const limited = await rejects(h.invoke("channels.list", {}));
  assert.equal(limited.code, "RATE_LIMITED");
  simulator.failNext({ method: "conversations.list", error: "service_unavailable" });
  assert.equal((await rejects(h.invoke("channels.list", {}))).code, "INTERNAL_ERROR");
  simulator.failNext({ method: "chat.postMessage", status: 503, afterApply: true });
  const lost = await rejects(h.invoke("messages.send", { channel: "C0GENERAL", text: "maybe" }, { idempotencyKey: "lost" }));
  assert.equal(lost.code, "CONFLICT");
  assert.equal(lost.details.reason, "EFFECT_OUTCOME_UNKNOWN");
  assert.equal(lost.details.providerError.outcome, "unknown");
  // The message exists: the reference lets the caller find it instead of sending twice.
  const posted = simulator.messages(T, "C0GENERAL");
  assert.equal(posted.length, 1);
  assert.equal(posted[0]!._metadata.event_payload.reference, messageReference("lost"));
  simulator.uninstall(T);
  const revoked = await rejects(h.invoke("workspace.get", {}));
  assert.equal(revoked.code, "UNAUTHORIZED");
  assert.equal(simulator.token(tokens.access_token)?.revoked, true);
});

test("webhooks: v0 signature over timestamp and body, either current secret (rotation), five-minute window, missing headers", () => {
  const now = new Date("2026-12-09T12:00:00Z");
  const ts = String(Math.floor(now.getTime() / 1000));
  const body = JSON.stringify({ type: "event_callback", team_id: T, api_app_id: "A0SIMAPP", event_id: "Ev1", event_time: Number(ts), token: "legacy", event: { type: "message", channel: "C1", user: ALICE, ts: "1.1" } });
  const headers = (secret: string, at = ts) => ({ "content-type": "application/json", "x-slack-request-timestamp": at, "x-slack-signature": slackSignature(secret, at, body) });
  const accepted = verifySlackRequest(enc(body), headers(SECRET), [SECRET, PREVIOUS], now);
  assert.ok(!("refused" in accepted));
  assert.equal(accepted.id, "Ev1");
  assert.equal((accepted.payload as any).body.token, undefined, "the verification token is not kept");
  assert.ok(!("refused" in verifySlackRequest(enc(body), headers(PREVIOUS), [SECRET, PREVIOUS], now)));
  assert.equal((verifySlackRequest(enc(body), headers("wrong"), [SECRET], now) as any).reason, "bad_signature");
  const stale = String(Number(ts) - 301);
  assert.equal((verifySlackRequest(enc(body), headers(SECRET, stale), [SECRET], now) as any).reason, "stale_timestamp");
  const future = String(Number(ts) + 301);
  assert.equal((verifySlackRequest(enc(body), headers(SECRET, future), [SECRET], now) as any).reason, "stale_timestamp");
  assert.equal((verifySlackRequest(enc(body), { "x-slack-request-timestamp": ts }, [SECRET], now) as any).reason, "missing_header");
  assert.equal((verifySlackRequest(enc(body), headers(SECRET), [], now) as any).reason, "bad_signature");
  // Signed but not a Slack request type.
  const other = JSON.stringify({ type: "something_else" });
  assert.equal((verifySlackRequest(enc(other), { "x-slack-request-timestamp": ts, "x-slack-signature": slackSignature(SECRET, ts, other) }, [SECRET], now) as any).reason, "malformed");
  // Retries keep the event id.
  const retried = verifySlackRequest(enc(body), { ...headers(SECRET), "x-slack-retry-num": "2", "x-slack-retry-reason": "http_timeout" }, [SECRET], now);
  assert.ok(!("refused" in retried));
  assert.equal(retried.id, "Ev1");
  assert.equal((retried.payload as any).retryNum, 2);
});

test("webhooks: interactions arrive form-encoded; the response_url (a bearer URL) and token are stripped", () => {
  const now = new Date();
  const ts = String(Math.floor(now.getTime() / 1000));
  const payload = { type: "block_actions", token: "legacy", api_app_id: "A0SIMAPP", team: { id: T }, user: { id: ALICE, team_id: T }, trigger_id: "123.456.abc", response_url: "https://hooks.slack.com/actions/T/1/secret", channel: { id: "C0GENERAL" }, actions: [{ action_id: "approve", value: "42", action_ts: ts }] };
  const body = new URLSearchParams({ payload: JSON.stringify(payload) }).toString();
  const verified = verifySlackRequest(enc(body), { "content-type": "application/x-www-form-urlencoded", "x-slack-request-timestamp": ts, "x-slack-signature": slackSignature(SECRET, ts, body) }, [SECRET], now);
  assert.ok(!("refused" in verified));
  assert.equal(verified.id, "interaction.123.456.abc");
  const kept = (verified.payload as any).body;
  assert.equal(kept.response_url, undefined);
  assert.equal(kept.token, undefined);
  const classified = classifySlackEvent(verified);
  assert.equal(classified.kind, "interaction");
  if (classified.kind !== "interaction") return;
  assert.deepEqual(classified.accounts, [T]);
  assert.equal(classified.application, "A0SIMAPP");
  assert.deepEqual(classified.envelope.actor, { kind: "user", id: ALICE });
  assert.deepEqual(classified.envelope.resource, { kind: "channel", id: "C0GENERAL" });
  // A slash command (a form without payload) is refused, not misread.
  const command = "command=%2Fdeploy&text=now&team_id=T0ACME";
  assert.equal((verifySlackRequest(enc(command), { "content-type": "application/x-www-form-urlencoded", "x-slack-request-timestamp": ts, "x-slack-signature": slackSignature(SECRET, ts, command) }, [SECRET], now) as any).reason, "malformed");
});

test("events: classification gives routing candidates only, never authority; challenge, uninstall, tokens_revoked, rate-limit notice", () => {
  const event = (body: object) => ({ id: "Ev9", type: "x", payload: { kind: "event_callback", body, retryNum: null, retryReason: null } });
  const message = classifySlackEvent(event({ team_id: T, api_app_id: "A0SIMAPP", event_time: 1_700_000_000, authorizations: [{ team_id: "T0SHARED" }], event: { type: "message", subtype: "message_changed", channel: "C1", user: ALICE } }));
  assert.equal(message.kind, "event");
  if (message.kind !== "event") return;
  assert.deepEqual(message.accounts, [T, "T0SHARED"]);
  assert.equal(message.envelope.type, "message.message_changed");
  assert.equal(message.envelope.occurredAt, "2023-11-14T22:13:20.000Z");
  assert.equal(message.revokes, undefined);
  const uninstall = classifySlackEvent(event({ team_id: T, api_app_id: "A0SIMAPP", event: { type: "app_uninstalled" } }));
  assert.deepEqual(uninstall.kind === "event" && uninstall.revokes, { all: true });
  const revoked = classifySlackEvent(event({ team_id: T, api_app_id: "A0SIMAPP", event: { type: "tokens_revoked", tokens: { oauth: [ALICE], bot: ["U0ACMEBOT", "not an id"] } } }));
  assert.deepEqual(revoked.kind === "event" && revoked.revokes, { subjects: [ALICE, "U0ACMEBOT"] });
  const userChange = classifySlackEvent(event({ team_id: T, event: { type: "user_change", user: { id: ALICE } } }));
  assert.deepEqual(userChange.kind === "event" && userChange.envelope.resource, { kind: "user", id: ALICE });
  assert.deepEqual(classifySlackEvent({ id: "c", type: "url_verification", payload: { kind: "url_verification", body: { challenge: "abc" } } }), { kind: "challenge", response: { status: 200, contentType: "text/plain", body: "abc" } });
  assert.deepEqual(classifySlackEvent({ id: "r", type: "app_rate_limited", payload: { kind: "app_rate_limited", body: {} } }), { kind: "ignore", reason: "app_rate_limited" });
  // A forged team id that is not an id at all never becomes a candidate.
  const forged = classifySlackEvent(event({ team_id: "../T0ACME", event: { type: "message" } }));
  assert.deepEqual(forged.kind === "event" && forged.accounts, []);
});

test("the simulator signs deliveries, sends Slack's retries with the same event id, and honors event subscriptions", async () => {
  const { simulator, h } = await bot();
  const received: { headers: Record<string, string>; body: string }[] = [];
  simulator.configureDelivery(async (request) => { received.push(request); return { status: received.length === 1 ? 500 : 200 }; }, "https://app.example/slack/events");
  simulator.subscriptions = new Set(["message"]);
  simulator.externalMessage(T, "C0GENERAL", ALICE, "hello");
  simulator.externalChannel(T, "C0NEW", "new", ALICE);
  assert.deepEqual(simulator.pendingEvents().map((e) => e.type), ["message"]);
  assert.deepEqual(await simulator.flushEvents(), [500]);
  const eventId = JSON.parse(received[0]!.body).event_id;
  assert.equal(await simulator.retryEvent(eventId, 1), 200);
  assert.equal(JSON.parse(received[1]!.body).event_id, eventId);
  assert.equal(received[1]!.headers["x-slack-retry-num"], "1");
  for (const r of received) assert.ok(!("refused" in verifySlackRequest(enc(r.body), r.headers, [SECRET], new Date())));
  void h;
});
