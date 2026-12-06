import { test } from "node:test";
import assert from "node:assert/strict";
import { MemoryProviderConnection } from "@appport/core";
import { STRIPE_API_KEY_STRATEGY } from "../src/provider.js";
import { createStripeHarness, simulatorConnection, StripeSimulator } from "../src/testing/index.js";
import { parseForm, parseSearchQuery } from "../src/testing/simulator.js";

const input = (name: string) => ({ name, reference: { key: "accountId", value: "acct_1" } });

test("simulator: idempotency keys are scoped per mode and expire after 24 hours, as Stripe's do", async () => {
  let now = Date.UTC(2026, 11, 6);
  const simulator = new StripeSimulator({ clock: () => now });
  const h = () => createStripeHarness({ connection: simulatorConnection(simulator) });
  const first = await (await h()).invoke("customers.create", input("A"), { idempotencyKey: "k1" });
  assert.equal((await (await h()).invoke("customers.create", input("A"), { idempotencyKey: "k1" })).id, first.id);
  // The same key in live mode is another key.
  const live = await createStripeHarness({ connection: simulatorConnection(simulator, { key: simulator.liveSecretKey }) });
  assert.notEqual((await live.invoke("customers.create", input("B"), { idempotencyKey: "k1" })).id, first.id);
  now += 24 * 60 * 60 * 1000 + 1;
  const after = await (await h()).invoke("customers.create", input("C"), { idempotencyKey: "k1" });
  assert.notEqual(after.id, first.id);
  assert.equal(simulator.customers.size, 3);
});

test("simulator: replays carry Idempotent-Replayed; unauthenticated requests are 401", async () => {
  const simulator = new StripeSimulator();
  const auth = { authorization: `Bearer ${simulator.secretKey}`, "idempotency-key": "k" };
  const one = await simulator.fetch({ url: "https://api.stripe.com/v1/customers", method: "POST", headers: auth, body: "name=A" });
  const two = await simulator.fetch({ url: "https://api.stripe.com/v1/customers", method: "POST", headers: auth, body: "name=A" });
  assert.equal(one.headers.get("idempotent-replayed"), null);
  assert.equal(two.headers.get("idempotent-replayed"), "true");
  assert.deepEqual(await two.json(), await one.json());
  assert.equal((await simulator.fetch({ url: "https://api.stripe.com/v1/customers/x" })).status, 401);
});

test("simulator: form and search query parsing", () => {
  assert.deepEqual(parseForm("a=1&b%5Bc%5D=x%20y&d%5B0%5D%5Be%5D=f&g=h+i"), { a: "1", b: { c: "x y" }, d: { "0": { e: "f" } }, g: "h i" });
  assert.deepEqual(parseSearchQuery("metadata['accountId']:'acct_1' AND status:'succeeded'"), [{ field: "metadata", key: "accountId", value: "acct_1" }, { field: "status", value: "succeeded" }]);
  assert.deepEqual(parseSearchQuery("metadata['k']:'it\\'s'"), [{ field: "metadata", key: "k", value: "it's" }]);
  for (const bad of ["", "metadata['k']", "status:'a' OR status:'b'", "x"]) assert.equal(parseSearchQuery(bad), null, bad);
});

test("simulator over HTTP: the provider through a real socket, and the hosted checkout page", async () => {
  const simulator = new StripeSimulator();
  const url = await simulator.listen();
  try {
    const connection = new MemoryProviderConnection({
      id: "http",
      strategy: STRIPE_API_KEY_STRATEGY,
      credential: simulator.secretKey,
      respond: (request) => fetch(request.url, { method: request.method ?? "GET", headers: request.headers as Record<string, string>, ...(request.body !== undefined ? { body: request.body as string } : {}) })
    });
    const h = await createStripeHarness({ connection, config: { apiBase: url } });
    const customer = await h.invoke("customers.create", input("Http"), { idempotencyKey: "http:1" });
    const session = await h.invoke("checkout.sessions.create", { mode: "setup", customer: customer.id, success_url: "https://app.example/done", payment_method_types: ["card"], reference: { key: "checkoutId", value: "chk_h" } }, { idempotencyKey: "http:2" });
    assert.equal(session.url, `${url}/checkout/${session.id}`);
    const page = await fetch(session.url);
    assert.match(await page.text(), /Simulated Stripe · test mode/);
    const done = await fetch(`${session.url}/complete`, { method: "POST", body: "card=pm_card_visa", headers: { "content-type": "application/x-www-form-urlencoded" }, redirect: "manual" });
    assert.equal(done.status, 303);
    assert.equal(done.headers.get("location"), "https://app.example/done");
    assert.equal((await h.invoke("checkout.sessions.retrieve", { id: session.id })).status, "complete");
    simulator.failNext({ kind: "lost-after-effect" });
    await assert.rejects(h.invoke("customers.create", input("Lost"), { idempotencyKey: "http:3" }), /EFFECT_OUTCOME_UNKNOWN|outcome is unknown/);
  } finally {
    await simulator.close();
  }
});
