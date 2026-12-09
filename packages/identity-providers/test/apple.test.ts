import assert from "node:assert/strict";
import { test } from "node:test";

import { exportPKCS8, generateKeyPair, decodeJwt, decodeProtectedHeader } from "jose";

import { APPLE_MAX_CLIENT_SECRET_SECONDS, appleClientSecret, appleIdentityProvider } from "../src/index.js";
import { APPLE_CLIENT, APPLE_REDIRECT, appleAlice, authorize, code, signIn, world } from "./helpers.js";

test("apple: first sign-in — form_post, ES256 client secret accepted by the provider, name kept as unsigned display data, refresh token in authority custody", async () => {
  const w = await world();
  const { begun, callback } = await authorize(w, "apple", appleAlice);
  const url = new URL(begun.authorizationUrl);
  assert.equal(url.origin + url.pathname, "https://appleid.apple.com/auth/authorize");
  assert.equal(url.searchParams.get("response_mode"), "form_post");
  assert.equal(url.searchParams.get("scope"), "name email");
  assert.equal(callback.method, "POST");
  assert.ok(callback.parameters.user, "Apple sends the name on the first authorization");

  const result = await w.flow.complete({ provider: "apple", parameters: callback.parameters, binding: begun.binding });
  if (result.purpose !== "sign_in") throw new Error("expected sign_in");
  const [identity] = w.authority.identitiesOf(result.result.person.id);
  assert.equal(identity!.issuer, "https://appleid.apple.com");
  assert.equal(identity!.subject, appleAlice.sub);
  assert.deepEqual(identity!.profile, { givenName: "Alice", familyName: "Doe", name: "Alice Doe", source: "first_authorization" });
  assert.deepEqual(identity!.email, { address: "alice@example.com", verified: true, privateRelay: false });
  assert.equal(w.authority.holdsGrant(identity!.id), true, "the refresh token went to the authority");
  assert.doesNotMatch(JSON.stringify(result), /rt_/, "the application never sees the provider grant");
});

test("apple: repeat sign-in — no name is sent, identity is unchanged and the stored display name is kept", async () => {
  const w = await world();
  const first = await signIn(w, "apple", appleAlice);
  const { begun, callback } = await authorize(w, "apple", appleAlice);
  assert.equal(callback.parameters.user, undefined);
  const second = await w.flow.complete({ provider: "apple", parameters: callback.parameters, binding: begun.binding });
  if (first.purpose !== "sign_in" || second.purpose !== "sign_in") throw new Error();
  assert.equal(second.result.person.id, first.result.person.id);
  assert.equal(w.authority.identitiesOf(first.result.person.id)[0]!.profile?.name, "Alice Doe");
});

test("apple: private relay — the relay address is a verified attribute flagged as relay; string booleans are read", async () => {
  const w = await world();
  const result = await signIn(w, "apple", { sub: "001111.relay", privateRelay: true, givenName: "R" });
  if (result.purpose !== "sign_in") throw new Error();
  const [identity] = w.authority.identitiesOf(result.result.person.id);
  assert.match(identity!.email!.address, /@privaterelay\.appleid\.com$/);
  assert.equal(identity!.email!.verified, true);
  assert.equal(identity!.email!.privateRelay, true);
});

test("apple: the unsigned `user` field cannot change who signed in; malformed `user` is ignored", async () => {
  const w = await world();
  const { begun, callback } = await authorize(w, "apple", appleAlice);
  const forged = { ...callback.parameters, user: JSON.stringify({ name: { firstName: "Mallory" }, email: "victim@example.com" }) };
  const result = await w.flow.complete({ provider: "apple", parameters: forged, binding: begun.binding });
  if (result.purpose !== "sign_in") throw new Error();
  const [identity] = w.authority.identitiesOf(result.result.person.id);
  assert.equal(identity!.subject, appleAlice.sub);
  assert.equal(identity!.email!.address, "alice@example.com", "e-mail comes from the signed token only");
  assert.equal(identity!.profile!.source, "first_authorization");
  const parsed = w.appleAdapter.parseCallback({ state: "s", code: "c", user: "{not json" });
  assert.equal(parsed.unsignedProfile, null);
});

for (const [name, tamper, expected] of [
  ["invalid signature", { unpublishedKey: true }, "signature_invalid"],
  ["wrong issuer", { claims: (c: Record<string, unknown>) => { c.iss = "https://accounts.google.com"; } }, "issuer_mismatch"],
  ["wrong audience", { claims: (c: Record<string, unknown>) => { c.aud = "com.other.app"; } }, "audience_mismatch"],
  ["wrong nonce", { claims: (c: Record<string, unknown>) => { c.nonce = "other"; } }, "nonce_mismatch"],
  ["expired token", { claims: (c: Record<string, unknown>) => { c.exp = Number(c.iat) - 120; } }, "token_expired"],
  ["HS256 header", { header: (h: Record<string, unknown>) => { h.alg = "HS256"; } }, "algorithm_not_allowed"]
] as const) {
  test(`apple: refuses an ID token with ${name} (${expected})`, async () => {
    const w = await world();
    const { begun, callback } = await authorize(w, "apple", appleAlice);
    w.apple.tamperNext(tamper as never);
    await assert.rejects(w.flow.complete({ provider: "apple", parameters: callback.parameters, binding: begun.binding }), code(expected));
    assert.equal(w.authority.history().length, 0);
  });
}

test("apple: issuer confusion — a genuine Google token for the same client id is not an Apple token", async () => {
  const w = await world();
  const googleToken = await w.google.issueIdToken({ sub: appleAlice.sub }, { nonce: "n" });
  await assert.rejects(w.appleAdapter.verifyIdToken(googleToken, { nonce: "n", now: new Date(w.now()) }), (e) => ["unknown_key", "issuer_mismatch", "audience_mismatch"].includes((e as { code: string }).code));
});

test("apple: key rotation — new key fetched on demand, retired key refused after the cache expires", async () => {
  const w = await world({ jwksMaxAgeSeconds: 120 });
  await signIn(w, "apple", appleAlice);
  const old = await w.apple.issueIdToken(appleAlice, { nonce: "n" });
  w.clock.advance(61);
  await w.apple.rotateKeys({ retireOld: true });
  await signIn(w, "apple", appleAlice);
  w.clock.advance(121);
  await assert.rejects(w.appleAdapter.verifyIdToken(old, { nonce: "n", now: new Date(w.now()) }), code("unknown_key"));
  assert.deepEqual(w.appleAdapter.keyHealth().keyIds, [w.apple.currentKeyId]);
});

test("apple: client secret is an ES256 JWT built with jose — header, claims and lifetime limits", async () => {
  const { privateKey } = await generateKeyPair("ES256", { extractable: true });
  const pem = await exportPKCS8(privateKey);
  const now = Date.parse("2026-12-01T00:00:00Z");
  const secret = await appleClientSecret({ teamId: "TEAM123456", clientId: APPLE_CLIENT, keyId: "KEY1234567", privateKey: pem, now });
  assert.deepEqual(decodeProtectedHeader(secret.value), { alg: "ES256", kid: "KEY1234567" });
  const claims = decodeJwt(secret.value);
  assert.equal(claims.iss, "TEAM123456");
  assert.equal(claims.sub, APPLE_CLIENT);
  assert.equal(claims.aud, "https://appleid.apple.com");
  assert.equal(claims.exp! - claims.iat!, 3600);
  await assert.rejects(appleClientSecret({ teamId: "TEAM123456", clientId: APPLE_CLIENT, keyId: "KEY1234567", privateKey: pem, now, ttlSeconds: APPLE_MAX_CLIENT_SECRET_SECONDS + 1 }));
  await assert.rejects(appleClientSecret({ teamId: "short", clientId: APPLE_CLIENT, keyId: "KEY1234567", privateKey: pem, now }));
});

test("apple: a client secret signed with the wrong key is refused by the provider (token_exchange_failed)", async () => {
  const w = await world();
  const { privateKey } = await generateKeyPair("ES256", { extractable: true });
  const wrong = await exportPKCS8(privateKey);
  const adapter = appleIdentityProvider({ teamId: "TEAM123456", clientId: APPLE_CLIENT, keyId: "KEY1234567", privateKey: async () => wrong, redirectUris: [APPLE_REDIRECT], transport: w.apple.fetch, now: w.now });
  const { callback } = await authorize(w, "apple", appleAlice);
  await assert.rejects(adapter.exchangeCode({ code: callback.parameters.code!, redirectUri: APPLE_REDIRECT }), code("token_exchange_failed"));
});

test("apple: redirect URIs must be https; state replay is refused", async () => {
  assert.throws(() => appleIdentityProvider({ teamId: "TEAM123456", clientId: APPLE_CLIENT, keyId: "KEY1234567", privateKey: async () => "", redirectUris: ["http://127.0.0.1/cb"] }), /https/);
  const w = await world();
  const { begun, callback } = await authorize(w, "apple", appleAlice);
  await w.flow.complete({ provider: "apple", parameters: callback.parameters, binding: begun.binding });
  await assert.rejects(w.flow.complete({ provider: "apple", parameters: callback.parameters, binding: begun.binding }), code("state_replayed"));
});

test("apple: user cancellation is provider_denied", async () => {
  const w = await world();
  const { begun, callback } = await authorize(w, "apple", appleAlice, { deny: true });
  await assert.rejects(w.flow.complete({ provider: "apple", parameters: callback.parameters, binding: begun.binding }), code("provider_denied"));
});
