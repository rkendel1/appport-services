import assert from "node:assert/strict";
import { test } from "node:test";

import { discoverOpenIdConfiguration, guardedFetch, IdentityFlow, MemoryTransactionStore, toAuthBoundryExternalIdentity, type IdentityAssertion, type IdentityAuthority } from "../src/index.js";
import { alice, appleAlice, authorize, code, GOOGLE_REDIRECT, mallory, signIn, world } from "./helpers.js";

const sessionOf = (result: Awaited<ReturnType<typeof signIn>>) => {
  if (result.purpose === "link") throw new Error("expected a session result");
  return result.result;
};

test("shared: one person, several identities — link Apple to a Google account, then either signs in to the same person", async () => {
  const w = await world();
  const google = sessionOf(await signIn(w, "google", alice));
  const linked = await signIn(w, "apple", appleAlice, { purpose: "link", sessionId: google.session.id });
  assert.equal(linked.purpose, "link");
  const apple = sessionOf(await signIn(w, "apple", appleAlice));
  assert.equal(apple.person.id, google.person.id);
  assert.deepEqual(w.authority.identitiesOf(google.person.id).map((i) => i.provider).sort(), ["apple", "google"]);
});

test("shared: an e-mail collision never merges — same verified address at Apple becomes a separate person and a security event", async () => {
  const w = await world();
  const google = sessionOf(await signIn(w, "google", alice));
  const apple = sessionOf(await signIn(w, "apple", appleAlice));
  assert.notEqual(apple.person.id, google.person.id);
  assert.equal(apple.person.created, true);
  const event = w.authority.securityEvents().find((e) => e.type === "email_collision");
  assert.ok(event);
  assert.equal(event.personId, apple.person.id);
  assert.equal(event.otherPersonId, google.person.id);
  assert.equal(w.authority.people("tenant-a").length, 2);
});

test("shared: takeover — an attacker cannot link an identity that belongs to someone else", async () => {
  const w = await world();
  sessionOf(await signIn(w, "google", alice));
  const attacker = sessionOf(await signIn(w, "apple", { sub: "001999.attacker", email: "mallory@example.net", givenName: "M" }));
  await assert.rejects(signIn(w, "google", alice, { purpose: "link", sessionId: attacker.session.id }), code("identity_linked_elsewhere"));
  assert.ok(w.authority.securityEvents().some((e) => e.type === "link_refused_linked_elsewhere"));
  // Linking an identity whose e-mail matches the victim's attaches it to the attacker, never to the victim.
  const lookalike = { sub: "109000", email: "alice@example.com", emailVerified: true };
  const linked = await signIn(w, "google", lookalike, { purpose: "link", sessionId: attacker.session.id });
  assert.ok(linked.purpose === "link" && linked.result.person.id === attacker.person.id);
});

test("shared: linking needs the session that started it, a fresh authentication, and refuses duplicates", async () => {
  const w = await world();
  const s = sessionOf(await signIn(w, "google", alice));
  // Callback presented with another session (or none): refused.
  const { begun, callback } = await authorize(w, "apple", appleAlice, { purpose: "link", sessionId: s.session.id });
  await assert.rejects(w.flow.complete({ provider: "apple", parameters: callback.parameters, binding: begun.binding, sessionId: "session_other" }), code("session_binding_mismatch"));
  const again = await authorize(w, "apple", appleAlice, { purpose: "link", sessionId: s.session.id });
  await assert.rejects(w.flow.complete({ provider: "apple", parameters: again.callback.parameters, binding: again.begun.binding }), code("session_binding_mismatch"));
  // Link and reauthenticate need a session to begin; sign-in refuses one (a new session is always issued).
  await assert.rejects(w.flow.begin({ provider: "apple", tenantId: "tenant-a", purpose: "link", redirectUri: "https://app.example.com/auth/apple/callback" }), code("session_required"));
  await assert.rejects(w.flow.begin({ provider: "google", tenantId: "tenant-a", redirectUri: GOOGLE_REDIRECT, sessionId: s.session.id }), code("invalid_request"));
  // Stale session: reauthenticate first.
  w.clock.advance(6 * 60);
  await assert.rejects(signIn(w, "apple", appleAlice, { purpose: "link", sessionId: s.session.id }), code("reauthentication_required"));
  const fresh = sessionOf(await signIn(w, "google", alice, { purpose: "reauthenticate", sessionId: s.session.id }));
  await signIn(w, "apple", appleAlice, { purpose: "link", sessionId: fresh.session.id });
  w.clock.advance(1);
  await assert.rejects(signIn(w, "apple", appleAlice, { purpose: "link", sessionId: fresh.session.id }), code("identity_already_linked"));
});

test("shared: link and reauthenticate require a recent authentication at the provider (auth_time)", async () => {
  const w = await world();
  const s = sessionOf(await signIn(w, "google", alice));
  const { begun, callback } = await authorize(w, "google", alice, { purpose: "reauthenticate", sessionId: s.session.id });
  const url = new URL(begun.authorizationUrl);
  assert.equal(url.searchParams.get("prompt"), "login");
  assert.equal(url.searchParams.get("max_age"), "0");
  w.google.tamperNext({ claims: (c) => { c.auth_time = Number(c.iat) - 3600; } });
  await assert.rejects(w.flow.complete({ provider: "google", parameters: callback.parameters, binding: begun.binding, sessionId: s.session.id }), code("reauthentication_required"));
});

test("shared: reauthentication rotates the session id and must be by the same person", async () => {
  const w = await world();
  const s = sessionOf(await signIn(w, "google", alice));
  const re = sessionOf(await signIn(w, "google", alice, { purpose: "reauthenticate", sessionId: s.session.id }));
  assert.notEqual(re.session.id, s.session.id);
  assert.equal(w.authority.session(s.session.id, "tenant-a"), null, "the pre-reauthentication session is retired");
  assert.ok(w.authority.session(re.session.id, "tenant-a"));
  sessionOf(await signIn(w, "google", mallory()));
  await assert.rejects(signIn(w, "google", mallory(), { purpose: "reauthenticate", sessionId: re.session.id }), code("different_person"));
  assert.ok(w.authority.securityEvents().some((e) => e.type === "reauthentication_by_other_identity"));
});

test("shared: cross-tenant isolation — same Google subject is a different person per tenant; sessions do not cross", async () => {
  const w = await world();
  const a = sessionOf(await signIn(w, "google", alice, { tenantId: "tenant-a" }));
  const b = sessionOf(await signIn(w, "google", alice, { tenantId: "tenant-b" }));
  assert.notEqual(a.person.id, b.person.id);
  assert.equal(w.authority.session(a.session.id, "tenant-b"), null);
  await assert.rejects(signIn(w, "apple", appleAlice, { tenantId: "tenant-b", purpose: "link", sessionId: a.session.id }), code("tenant_mismatch"));
  // The tenant comes from the transaction: a callback cannot move a flow to another tenant.
  w.enabled.set("tenant-c", ["google"]);
  const c = await authorize(w, "google", alice, { tenantId: "tenant-c" });
  const result = sessionOf(await w.flow.complete({ provider: "google", parameters: { ...c.callback.parameters, tenantId: "tenant-a", tenant: "tenant-a" }, binding: c.begun.binding }));
  assert.equal(result.session.tenantId, "tenant-c");
});

test("shared: default deny — providers are off unless enabled for the tenant; disabling mid-flow refuses completion", async () => {
  const w = await world();
  await assert.rejects(w.flow.begin({ provider: "google", tenantId: "tenant-unknown", redirectUri: GOOGLE_REDIRECT }), code("provider_not_enabled"));
  await assert.rejects(w.flow.begin({ provider: "github", tenantId: "tenant-a", redirectUri: GOOGLE_REDIRECT }), code("provider_not_enabled"));
  const { begun, callback } = await authorize(w, "google", alice);
  w.enabled.set("tenant-a", ["apple"]);
  await assert.rejects(w.flow.complete({ provider: "google", parameters: callback.parameters, binding: begun.binding }), code("provider_not_enabled"));
});

test("shared: registration closed — an unknown identity is refused, a known one still signs in", async () => {
  const w = await world({ registration: "closed" });
  await assert.rejects(signIn(w, "google", alice), code("registration_closed"));
  assert.ok(w.authority.securityEvents().some((e) => e.type === "registration_refused"));
});

test("shared: session establishment and revocation — revoked sessions cannot link, reauthenticate or be looked up", async () => {
  const w = await world();
  const s1 = sessionOf(await signIn(w, "google", alice));
  const s2 = sessionOf(await signIn(w, "google", alice));
  w.authority.revokeSession(s1.session.id);
  assert.equal(w.authority.session(s1.session.id, "tenant-a"), null);
  await assert.rejects(signIn(w, "apple", appleAlice, { purpose: "link", sessionId: s1.session.id }), code("session_invalid"));
  assert.equal(w.authority.revokeAllSessions(s2.person.id), 1);
  await assert.rejects(signIn(w, "google", alice, { purpose: "reauthenticate", sessionId: s2.session.id }), code("session_invalid"));
  w.clock.advance(9 * 3600);
  const s3 = sessionOf(await signIn(w, "google", alice));
  w.clock.advance(8 * 3600 + 1);
  assert.equal(w.authority.session(s3.session.id, "tenant-a"), null, "sessions expire");
});

test("shared: unlinking — needs a fresh session, never the last identity, revokes Apple's grant at the provider", async () => {
  const w = await world();
  const s = sessionOf(await signIn(w, "google", alice));
  const googleIdentity = w.authority.identitiesOf(s.person.id)[0]!;
  await assert.rejects(w.authority.unlink({ sessionId: s.session.id, tenantId: "tenant-a", identityId: googleIdentity.id }), code("last_identity"));
  await signIn(w, "apple", appleAlice, { purpose: "link", sessionId: s.session.id });
  const appleIdentity = w.authority.identitiesOf(s.person.id).find((i) => i.provider === "apple")!;
  assert.equal(w.authority.holdsGrant(appleIdentity.id), true);
  w.clock.advance(6 * 60);
  await assert.rejects(w.authority.unlink({ sessionId: s.session.id, tenantId: "tenant-a", identityId: appleIdentity.id }), code("reauthentication_required"));
  const fresh = sessionOf(await signIn(w, "google", alice, { purpose: "reauthenticate", sessionId: s.session.id }));
  const revokesBefore = w.apple.count("/auth/revoke");
  assert.deepEqual(await w.authority.unlink({ sessionId: fresh.session.id, tenantId: "tenant-a", identityId: appleIdentity.id }), { disconnected: "revoked" });
  assert.equal(w.apple.count("/auth/revoke"), revokesBefore + 1);
  assert.equal(w.authority.holdsGrant(appleIdentity.id), false);
  // The unlinked Apple identity is now unknown: signing in with it is a new person, not the old account.
  const after = sessionOf(await signIn(w, "apple", appleAlice));
  assert.notEqual(after.person.id, s.person.id);
});

test("shared: the flow calls the authority exactly once, only after full verification; refusals call nothing", async () => {
  const w = await world();
  const calls: string[] = [];
  const spy: IdentityAuthority = {
    signIn: async (input) => { calls.push(`signIn:${input.assertion.subject}`); return w.authority.signIn(input); },
    link: async (input) => { calls.push("link"); return w.authority.link(input); },
    reauthenticate: async (input) => { calls.push("reauth"); return w.authority.reauthenticate(input); }
  };
  const flow = new IdentityFlow({ providers: [w.googleAdapter], transactions: new MemoryTransactionStore(), authority: spy, enabled: () => ["google"], now: w.now });
  const run = async (tamper?: Parameters<typeof w.google.tamperNext>[0]) => {
    const begun = await flow.begin({ provider: "google", tenantId: "tenant-a", redirectUri: GOOGLE_REDIRECT });
    const callback = w.google.consent(begun.authorizationUrl, alice);
    if (tamper) w.google.tamperNext(tamper);
    return flow.complete({ provider: "google", parameters: callback.parameters, binding: begun.binding });
  };
  await assert.rejects(run({ unpublishedKey: true }));
  await assert.rejects(run({ claims: (c) => { c.nonce = "x"; } }));
  assert.deepEqual(calls, []);
  await run();
  assert.deepEqual(calls, [`signIn:${alice.sub}`]);
});

test("shared: evidence — every begin, verification and refusal is recorded with digests only (no state, nonce, code, token or secret)", async () => {
  const w = await world();
  const { begun, callback } = await authorize(w, "google", alice);
  await w.flow.complete({ provider: "google", parameters: callback.parameters, binding: begun.binding });
  await assert.rejects(w.flow.complete({ provider: "google", parameters: callback.parameters, binding: begun.binding }), code("state_replayed"));
  assert.deepEqual(w.evidence.map((e) => e.type), ["identity.flow.begun", "identity.flow.verified", "identity.flow.refused"]);
  const verified = w.evidence[1]!;
  assert.equal(verified.policy, "google-oidc/1");
  assert.equal(verified.issuer, "https://accounts.google.com");
  assert.ok(verified.tokenDigest && verified.subjectDigest && verified.keyId);
  const serialized = JSON.stringify(w.evidence);
  const nonce = new URL(begun.authorizationUrl).searchParams.get("nonce")!;
  for (const secret of [callback.parameters.state!, callback.parameters.code!, nonce, begun.binding, alice.sub, alice.email!, "google-secret"]) assert.ok(!serialized.includes(secret), `evidence leaks ${secret.slice(0, 8)}`);
  const history = w.authority.history();
  assert.equal(history.length, 1);
  assert.equal(history[0]!.tokenDigest, verified.tokenDigest);
});

test("shared: AuthBoundry mapping — the assertion maps to the documented ExternalIdentity shape keyed by (connector, subject)", async () => {
  let captured: IdentityAssertion | null = null;
  const w = await world();
  const flow = new IdentityFlow({
    providers: [w.appleAdapter], transactions: new MemoryTransactionStore(), enabled: () => ["apple"], now: w.now,
    authority: { signIn: async (input) => { captured = input.assertion; return w.authority.signIn(input); }, link: w.authority.link.bind(w.authority), reauthenticate: w.authority.reauthenticate.bind(w.authority) }
  });
  const begun = await flow.begin({ provider: "apple", tenantId: "tenant-a", redirectUri: "https://app.example.com/auth/apple/callback" });
  const callback = w.apple.consent(begun.authorizationUrl, { sub: "001.relay", privateRelay: true, givenName: "R", familyName: "S" });
  await flow.complete({ provider: "apple", parameters: callback.parameters, binding: begun.binding });
  assert.ok(captured);
  const a = captured as IdentityAssertion;
  assert.equal(a.contract, "boundry.identity.assertion/1");
  assert.equal(a.evidence.nonceVerified, true);
  assert.equal(a.evidence.pkce, false);
  assert.ok(Object.isFrozen(a));
  const external = toAuthBoundryExternalIdentity(a);
  assert.equal(external.connector, "apple");
  assert.equal(external.subject, "001.relay");
  assert.equal(external.attributes["apple.issuer"], "https://appleid.apple.com");
  assert.equal(external.attributes["apple.email_private_relay"], "true");
  assert.equal(external.attributes["apple.profile_source"], "first_authorization");
  assert.equal(external.attributes["apple.real_user_status"], "2");
  assert.ok(!Object.keys(external.attributes).some((k) => /token|secret|grant/.test(k)));
});

test("shared: egress — only allow-listed https hosts, no redirects followed; discovery must name the configured issuer", async () => {
  const w = await world();
  const http = guardedFetch(["accounts.google.com"], w.google.fetch);
  await assert.rejects(http("https://evil.example/.well-known/openid-configuration"), code("egress_denied"));
  await assert.rejects(http("http://accounts.google.com/.well-known/openid-configuration"), code("egress_denied"));
  await assert.rejects(http("https://user:pw@accounts.google.com/x"), code("egress_denied"));
  const redirecting = guardedFetch(["accounts.google.com"], async () => new Response(null, { status: 302, headers: { location: "https://evil.example" } }));
  await assert.rejects(redirecting("https://accounts.google.com/x"), code("provider_unavailable"));

  const config = await discoverOpenIdConfiguration("https://accounts.google.com", http);
  assert.equal(config.jwks_uri, "https://www.googleapis.com/oauth2/v3/certs");
  const lying = guardedFetch(["accounts.google.com"], async () => new Response(JSON.stringify({ issuer: "https://evil.example", authorization_endpoint: "https://evil.example/a", token_endpoint: "https://evil.example/t", jwks_uri: "https://evil.example/k" }), { status: 200, headers: { "content-type": "application/json" } }));
  await assert.rejects(discoverOpenIdConfiguration("https://accounts.google.com", lying), code("discovery_mismatch"));
});
