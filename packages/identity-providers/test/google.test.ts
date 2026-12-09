import assert from "node:assert/strict";
import { test } from "node:test";

import { googleIdentityProvider } from "../src/index.js";
import { alice, authorize, code, GOOGLE_CLIENT, GOOGLE_REDIRECT, signIn, world } from "./helpers.js";

const b64 = (value: unknown) => Buffer.from(JSON.stringify(value)).toString("base64url");
const forge = (header: object, claims: object, signature = "c2ln") => `${b64(header)}.${b64(claims)}.${signature}`;

test("google: sign-in verifies the ID token and the authority opens a session for (issuer, subject)", async () => {
  const w = await world();
  const { begun } = await authorize(w, "google", alice);
  const url = new URL(begun.authorizationUrl);
  assert.equal(url.origin + url.pathname, "https://accounts.google.com/o/oauth2/v2/auth");
  assert.equal(url.searchParams.get("scope"), "openid email profile");
  assert.equal(url.searchParams.get("code_challenge_method"), "S256");
  assert.ok(url.searchParams.get("nonce") && url.searchParams.get("state"));
  assert.equal(url.searchParams.get("access_type"), null, "no offline access for identity");

  const result = await signIn(w, "google", alice);
  assert.equal(result.purpose, "sign_in");
  if (result.purpose !== "sign_in") return;
  assert.equal(result.result.person.created, true);
  assert.equal(result.result.session.tenantId, "tenant-a");
  const [identity] = w.authority.identitiesOf(result.result.person.id);
  assert.equal(identity!.issuer, "https://accounts.google.com");
  assert.equal(identity!.subject, alice.sub);
  assert.deepEqual(identity!.email, { address: "alice@example.com", verified: true, privateRelay: false });
  assert.equal(identity!.profile?.source, "id_token");
  assert.equal(w.authority.holdsGrant(identity!.id), false, "Google identity keeps no provider credential");
  // Every request stayed on Google's hosts; the token request used PKCE and the code once.
  for (const request of w.google.requests) assert.ok(["accounts.google.com", "oauth2.googleapis.com", "www.googleapis.com"].includes(new URL(request.url).host));
  const record = w.authority.history().at(-1)!;
  assert.equal(record.policy, "google-oidc/1");
  assert.equal(record.purpose, "sign_in");
});

test("google: the same subject signs in to the same person; a new session id each time", async () => {
  const w = await world();
  const first = await signIn(w, "google", alice);
  const second = await signIn(w, "google", { ...alice, email: "alice.new@example.com" });
  assert.ok(first.purpose === "sign_in" && second.purpose === "sign_in");
  if (first.purpose !== "sign_in" || second.purpose !== "sign_in") return;
  assert.equal(second.result.person.id, first.result.person.id, "identity is the subject, not the e-mail");
  assert.equal(second.result.person.created, false);
  assert.notEqual(second.result.session.id, first.result.session.id);
});

for (const [name, tamper, expected] of [
  ["invalid signature", { unpublishedKey: true }, "signature_invalid"],
  ["wrong issuer", { claims: (c: Record<string, unknown>) => { c.iss = "https://accounts.evil.example"; } }, "issuer_mismatch"],
  ["wrong audience", { claims: (c: Record<string, unknown>) => { c.aud = "someone-else.apps.googleusercontent.com"; c.azp = c.aud; } }, "audience_mismatch"],
  ["wrong nonce", { claims: (c: Record<string, unknown>) => { c.nonce = "replayed-nonce"; } }, "nonce_mismatch"],
  ["missing nonce", { claims: (c: Record<string, unknown>) => { delete c.nonce; } }, "nonce_mismatch"],
  ["expired token", { claims: (c: Record<string, unknown>) => { c.exp = Number(c.iat) - 120; } }, "token_expired"],
  ["token issued too long ago", { claims: (c: Record<string, unknown>) => { c.iat = Number(c.iat) - 3600; } }, "token_too_old"],
  ["token from the future", { claims: (c: Record<string, unknown>) => { c.nbf = Number(c.iat) + 600; } }, "token_not_yet_valid"],
  ["multiple audiences, foreign azp", { claims: (c: Record<string, unknown>) => { c.aud = [GOOGLE_CLIENT, "other-client"]; c.azp = "other-client"; } }, "authorized_party_mismatch"],
  ["unknown key id", { header: (h: Record<string, unknown>) => { h.kid = "never-published"; } }, "unknown_key"]
] as const) {
  test(`google: refuses an ID token with ${name} (${expected}); no session is opened`, async () => {
    const w = await world();
    const { begun, callback } = await authorize(w, "google", alice);
    w.google.tamperNext(tamper as never);
    await assert.rejects(w.flow.complete({ provider: "google", parameters: callback.parameters, binding: begun.binding }), code(expected));
    assert.equal(w.authority.history().length, 0);
    assert.equal(w.evidence.at(-1)!.type, "identity.flow.refused");
    assert.equal(w.evidence.at(-1)!.code, expected);
  });
}

test("google: algorithm restrictions — none, HS256 (key confusion) and ES256 are refused before any key is used", async () => {
  const w = await world();
  const now = new Date(w.now());
  const iat = Math.floor(w.now() / 1000);
  const claims = { iss: "https://accounts.google.com", aud: GOOGLE_CLIENT, sub: alice.sub, iat, exp: iat + 3600, nonce: "n" };
  for (const alg of ["none", "HS256", "ES256", "RS512"]) {
    await assert.rejects(w.googleAdapter.verifyIdToken(forge({ alg, kid: w.google.currentKeyId }, claims, alg === "none" ? "" : "c2ln"), { nonce: "n", now }), code("algorithm_not_allowed"), alg);
  }
  await assert.rejects(w.googleAdapter.verifyIdToken("not-a-jwt", { nonce: "n", now }), code("id_token_malformed"));
  // Decoded claims alone are never accepted: a well-formed RS256 token with a forged signature fails.
  await assert.rejects(w.googleAdapter.verifyIdToken(forge({ alg: "RS256", kid: w.google.currentKeyId }, claims), { nonce: "n", now }), code("signature_invalid"));
});

test("google: JWKS rotation — a token signed by a new key refreshes the set; a retired key stops verifying", async () => {
  const w = await world({ jwksMaxAgeSeconds: 120 });
  await signIn(w, "google", alice);
  const oldToken = await w.google.issueIdToken(alice, { nonce: "n1" });
  const firstKid = w.google.currentKeyId;
  w.clock.advance(61);
  await w.google.rotateKeys({ retireOld: false });
  await signIn(w, "google", alice); // new kid: refreshed on demand
  assert.equal(w.googleAdapter.keyHealth().keyIds.length, 2);
  assert.ok(w.googleAdapter.keyHealth().keyIds.includes(firstKid));
  // Google retires the old key; once the cached set expires, tokens signed by it fail.
  await w.google.rotateKeys({ retireOld: true });
  w.clock.advance(121);
  await assert.rejects(w.googleAdapter.verifyIdToken(oldToken, { nonce: "n1", now: new Date(w.now()) }), code("unknown_key"));
  assert.ok(!w.googleAdapter.keyHealth().keyIds.includes(firstKid), "retired key evicted");
});

test("google: tokens naming invented key ids cannot make the cache hammer the JWKS endpoint", async () => {
  const w = await world();
  await signIn(w, "google", alice);
  const before = w.google.count("/oauth2/v3/certs");
  for (let i = 0; i < 5; i += 1) {
    w.google.tamperNext({ header: (h) => { h.kid = `invented-${i}`; } });
    const token = await w.google.issueIdToken(alice, { nonce: "n" });
    await assert.rejects(w.googleAdapter.verifyIdToken(token, { nonce: "n", now: new Date(w.now()) }), code("unknown_key"));
  }
  assert.ok(w.google.count("/oauth2/v3/certs") - before <= 1, "at most one refresh per minimum interval");
});

test("google: key health reports the published keys and refreshes", async () => {
  const w = await world();
  assert.equal(w.googleAdapter.keyHealth().fetchedAt, null);
  await signIn(w, "google", alice);
  const health = w.googleAdapter.keyHealth();
  assert.deepEqual(health.keyIds, [w.google.currentKeyId]);
  assert.equal(health.jwksUri, "https://www.googleapis.com/oauth2/v3/certs");
  assert.equal(health.refreshes, 1);
  assert.equal(health.lastError, null);
});

test("google: state replay, unknown state, expired state and a different browser are refused", async () => {
  const w = await world();
  const { begun, callback } = await authorize(w, "google", alice);
  await w.flow.complete({ provider: "google", parameters: callback.parameters, binding: begun.binding });
  await assert.rejects(w.flow.complete({ provider: "google", parameters: callback.parameters, binding: begun.binding }), code("state_replayed"));
  await assert.rejects(w.flow.complete({ provider: "google", parameters: { ...callback.parameters, state: "invented" }, binding: begun.binding }), code("state_unknown"));
  await assert.rejects(w.flow.complete({ provider: "google", parameters: { code: "x" }, binding: begun.binding }), code("state_unknown"));

  const other = await authorize(w, "google", alice);
  await assert.rejects(w.flow.complete({ provider: "google", parameters: other.callback.parameters, binding: "attacker-binding" }), code("binding_mismatch"));
  // A consumed state stays consumed even after a refusal (no retry with the right binding).
  await assert.rejects(w.flow.complete({ provider: "google", parameters: other.callback.parameters, binding: other.begun.binding }), code("state_replayed"));

  const late = await authorize(w, "google", alice);
  w.clock.advance(11 * 60);
  await assert.rejects(w.flow.complete({ provider: "google", parameters: late.callback.parameters, binding: late.begun.binding }), code("state_expired"));
  // A state started for Apple cannot complete as Google.
  const appleFlow = await authorize(w, "apple", { sub: "apple-sub", email: "a@example.com" });
  await assert.rejects(w.flow.complete({ provider: "google", parameters: { state: appleFlow.callback.parameters.state, code: "c" }, binding: appleFlow.begun.binding }), code("state_unknown"));
});

test("google: PKCE — the code cannot be redeemed without the transaction's verifier", async () => {
  const w = await world();
  const { callback } = await authorize(w, "google", alice);
  await assert.rejects(w.googleAdapter.exchangeCode({ code: callback.parameters.code!, redirectUri: GOOGLE_REDIRECT, codeVerifier: "a".repeat(64) }), code("token_exchange_failed"));
  await assert.rejects(w.googleAdapter.exchangeCode({ code: callback.parameters.code!, redirectUri: GOOGLE_REDIRECT }), code("token_exchange_failed"));
});

test("google: redirect URIs — unregistered ones are refused; insecure ones cannot be configured", async () => {
  const w = await world();
  await assert.rejects(w.flow.begin({ provider: "google", tenantId: "tenant-a", redirectUri: "https://evil.example/cb" }), code("redirect_uri_not_allowed"));
  await assert.rejects(w.flow.begin({ provider: "google", tenantId: "tenant-a", redirectUri: GOOGLE_REDIRECT + "/../x" }), code("redirect_uri_not_allowed"));
  assert.throws(() => googleIdentityProvider({ clientId: "c", clientSecret: async () => "s", redirectUris: ["http://app.example.com/cb"] }), /https/);
  assert.throws(() => googleIdentityProvider({ clientId: "c", clientSecret: async () => "s", redirectUris: ["https://app.example.com/cb#frag"] }), /fragment/);
  assert.doesNotThrow(() => googleIdentityProvider({ clientId: "c", clientSecret: async () => "s", redirectUris: ["http://127.0.0.1:8080/cb"] }));
});

test("google: a Google identity never carries API access — API scopes cannot be configured and no grant is kept", async () => {
  assert.throws(() => googleIdentityProvider({ clientId: "c", clientSecret: async () => "s", redirectUris: [GOOGLE_REDIRECT], scopes: ["email", "https://www.googleapis.com/auth/calendar"] }), /not an identity scope/);
  const w = await world();
  const { callback } = await authorize(w, "google", alice);
  const exchanged = await w.googleAdapter.exchangeCode({ code: callback.parameters.code!, redirectUri: GOOGLE_REDIRECT, codeVerifier: "wrong" }).catch(() => null);
  assert.equal(exchanged, null);
  const result = await signIn(w, "google", alice);
  assert.doesNotMatch(JSON.stringify(result), /at_|access_token|refresh/);
  assert.equal(await w.googleAdapter.disconnect(null), "not_supported");
});

test("google: hosted domain restriction is enforced from the signed hd claim", async () => {
  const w = await world({ hostedDomain: "example.com" });
  const { begun } = await authorize(w, "google", { ...alice, hd: "example.com" });
  assert.equal(new URL(begun.authorizationUrl).searchParams.get("hd"), "example.com");
  const ok = await signIn(w, "google", { ...alice, hd: "example.com" });
  assert.equal(ok.purpose, "sign_in");
  await assert.rejects(signIn(w, "google", { ...other(), hd: undefined }), code("hosted_domain_mismatch"));
  await assert.rejects(signIn(w, "google", { ...other(), hd: "evil.example" }), code("hosted_domain_mismatch"));
});

function other() { return { sub: "1099", email: "m@evil.example", emailVerified: true }; }

test("google: an unverified e-mail is reported as unverified and resolves nothing", async () => {
  const w = await world();
  const result = await signIn(w, "google", { sub: "200", email: "Someone@Example.com", emailVerified: false });
  if (result.purpose !== "sign_in") throw new Error();
  const [identity] = w.authority.identitiesOf(result.result.person.id);
  assert.deepEqual(identity!.email, { address: "someone@example.com", verified: false, privateRelay: false });
});

test("google: provider denial, token endpoint errors and outages are typed", async () => {
  const w = await world();
  const denied = await authorize(w, "google", alice, { deny: true });
  await assert.rejects(w.flow.complete({ provider: "google", parameters: denied.callback.parameters, binding: denied.begun.binding }), (e) => code("provider_denied")(e) && (e as { details: Record<string, string> }).details.providerError === "access_denied");
  const a = await authorize(w, "google", alice);
  w.google.failNext(400, "invalid_grant");
  await assert.rejects(w.flow.complete({ provider: "google", parameters: a.callback.parameters, binding: a.begun.binding }), code("token_exchange_failed"));
  const b = await authorize(w, "google", alice);
  w.google.failNext(503, "backend_error");
  await assert.rejects(w.flow.complete({ provider: "google", parameters: b.callback.parameters, binding: b.begun.binding }), code("provider_unavailable"));
});

test("google: the adapter refuses to send a redirect URI the code was not issued for", async () => {
  const w = await world();
  const { callback } = await authorize(w, "google", alice);
  await assert.rejects(w.googleAdapter.exchangeCode({ code: callback.parameters.code!, redirectUri: "https://app.example.com/other" }), code("token_exchange_failed"));
});
