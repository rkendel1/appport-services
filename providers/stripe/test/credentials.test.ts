/**
 * R3: a Stripe key never appears in operation inputs or outputs, errors, logs, evidence (the host's call record),
 * process arguments, or the packed tarball; and the real-mode suite refuses live keys however it is started.
 */
import { test } from "node:test";
import assert from "node:assert/strict";
import { execFileSync, spawnSync } from "node:child_process";
import { mkdtempSync, readdirSync, readFileSync, rmSync, statSync } from "node:fs";
import { tmpdir } from "node:os";
import { dirname, join, resolve } from "node:path";
import { fileURLToPath } from "node:url";
import { randomBytes } from "node:crypto";
import type { ProviderCapabilityOptions } from "@appport/core";
import { toSchema } from "@appport/schema";
import { stripe } from "../src/index.js";
import { redactCredentials } from "../src/credentials.js";
import { createStripeHarness, simulatorConnection, StripeCallError, StripeSimulator } from "../src/testing/index.js";
import { createGuardedFetch, guardedConnection, PLACEHOLDER_KEY, RealModeRefused, resolveRealMode } from "./real-mode-guard.js";

const here = dirname(fileURLToPath(import.meta.url));
const root = resolve(here, "../..");
const KEYISH = /\b(?:sk|rk)_(?:test|live)_[A-Za-z0-9]{10,}|\bwhsec_[A-Za-z0-9]{10,}/;

/** Captures everything written to stdout/stderr and the console while `run` runs. */
async function captureOutput(run: () => Promise<void>): Promise<string> {
  const chunks: string[] = [];
  const out = process.stdout.write.bind(process.stdout);
  const err = process.stderr.write.bind(process.stderr);
  const methods = ["log", "info", "warn", "error", "debug"] as const;
  const saved = methods.map((m) => console[m]);
  process.stdout.write = ((chunk: unknown) => (chunks.push(String(chunk)), true)) as typeof process.stdout.write;
  process.stderr.write = ((chunk: unknown) => (chunks.push(String(chunk)), true)) as typeof process.stderr.write;
  methods.forEach((m) => (console[m] = (...args: unknown[]) => void chunks.push(args.map(String).join(" "))));
  try {
    await run();
  } finally {
    process.stdout.write = out;
    process.stderr.write = err;
    methods.forEach((m, i) => (console[m] = saved[i]!));
  }
  return chunks.join("\n");
}

test("operations: the key never appears in outputs, errors, logs, the call record or process arguments", async () => {
  const simulator = new StripeSimulator();
  const key = simulator.secretKey;
  const h = await createStripeHarness({ connection: simulatorConnection(simulator) });
  const seen: unknown[] = [];
  const logs = await captureOutput(async () => {
    const call = async (name: string, input: unknown, idempotencyKey?: string) => {
      try {
        seen.push(await h.invoke(name, input, idempotencyKey ? { idempotencyKey } : {}));
      } catch (error) {
        assert.ok(error instanceof StripeCallError);
        seen.push({ message: error.message, code: error.code, details: error.details });
      }
    };
    await call("customers.create", { email: "a@example.com", reference: { key: "accountId", value: "a1" } }, "c1");
    const customer = seen[0] as { id: string };
    await call("customers.retrieve", { id: customer.id });
    await call("paymentintents.create", { amount: 100, currency: "usd", customer: customer.id, payment_method: "pm_card_visa", confirm: true, reference: { key: "invoiceId", value: "i1" } }, "p1");
    await call("paymentintents.create", { amount: 100, currency: "usd", customer: customer.id, payment_method: "pm_card_chargeDeclined", confirm: true, reference: { key: "invoiceId", value: "i2" } }, "p2");
    await call("events.list", {});
    // Stripe's 401 echoes the key it was given (masked in production; here in full, the worst case).
    simulator.failNext({ kind: "status", status: 401, body: { error: { type: "invalid_request_error", message: `Invalid API Key provided: ${key}` } } });
    await call("customers.retrieve", { id: customer.id });
    simulator.failNext({ kind: "status", status: 500, body: { error: { type: "api_error", message: `internal: ${key}`, param: key } } });
    await call("customers.create", { email: "b@example.com", reference: { key: "accountId", value: "a2" } }, "c2");
    simulator.failNext({ kind: "lost-after-effect" });
    await call("customers.create", { email: "c@example.com", reference: { key: "accountId", value: "a3" } }, "c3");
  });
  const everything = JSON.stringify({ seen, logs, evidence: [...h.recorder.calls.values()], argv: process.argv });
  assert.ok(!everything.includes(key), "the key leaked");
  assert.ok(!KEYISH.test(everything), "something key-shaped leaked");
  assert.ok(everything.includes("sk_test_[redacted]"), "the echoed key was redacted, not dropped silently");
  // The key did reach the wire: as the host attached it, in the Authorization header only.
  assert.ok(simulator.requests.every((r) => r.headers.authorization === `Bearer ${key}` && !r.body.includes(key) && !r.query.includes(key)));
});

test("inputs: a key-shaped value anywhere in an operation's input is refused before anything is recorded or sent", async () => {
  const simulator = new StripeSimulator();
  const h = await createStripeHarness({ connection: simulatorConnection(simulator) });
  const leaked = `sk_live_${randomBytes(12).toString("hex")}`;
  const cases: Array<[string, unknown]> = [
    ["customers.create", { name: "x", metadata: { note: leaked }, reference: { key: "accountId", value: "a" } }],
    ["customers.create", { name: "x", reference: { key: "accountId", value: `rk_test_${"a".repeat(20)}` } }],
    ["customers.create", { name: "x", description: `whsec_${"b".repeat(20)}`, reference: { key: "accountId", value: "a" } }],
    ["customers.search", { metadataKey: "accountId", metadataValue: leaked }],
    ["paymentintents.create", { amount: 1, currency: "usd", description: `pay ${leaked}`, reference: { key: "invoiceId", value: "i" } }]
  ];
  for (const [name, input] of cases) {
    const consequential = name.endsWith(".create");
    const error = await h.invoke(name, input, consequential ? { idempotencyKey: "k" } : {}).then(() => assert.fail(`${name} accepted a key`), (e) => e as StripeCallError);
    assert.equal(error.code, "INVALID_INPUT", name);
    assert.equal(error.details.reason, "CREDENTIAL_IN_INPUT", name);
    assert.ok(!JSON.stringify({ m: error.message, d: error.details }).match(KEYISH), "the refusal does not repeat the value");
  }
  assert.equal(simulator.requests.length, 0);
  assert.equal(h.recorder.calls.size, 0);
  // No input field is a credential field: the key is the host's to attach.
  const credentialField = /^(api_?key|secret(_?key)?|token|access_?token|authorization|password|credential)$/i;
  const fields = (schema: unknown, out: string[] = []): string[] => {
    const s = schema as Record<string, any>;
    if (!s || typeof s !== "object") return out;
    for (const [name, child] of Object.entries(s.properties ?? {})) out.push(name), fields(child, out);
    for (const key of ["items", "additionalProperties"]) fields(s[key], out);
    for (const key of ["anyOf", "oneOf", "allOf"]) (s[key] ?? []).forEach((child: unknown) => fields(child, out));
    return out;
  };
  for (const capability of stripe.capabilities) {
    const options = capability.options as ProviderCapabilityOptions<unknown, unknown, unknown>;
    assert.deepEqual(fields(toSchema(options.input as never).toJSONSchema()).filter((f) => credentialField.test(f)), [], options.name);
  }
});

test("outputs: a key someone stored in Stripe by other means is redacted, not handed back", async () => {
  const simulator = new StripeSimulator();
  const h = await createStripeHarness({ connection: simulatorConnection(simulator) });
  const customer = await h.invoke("customers.create", { name: "x", reference: { key: "accountId", value: "a" } }, { idempotencyKey: "k" });
  const stored = `sk_live_${randomBytes(12).toString("hex")}`;
  simulator.customers.get(customer.id)!.metadata.note = `key ${stored}`;
  const out = await h.invoke("customers.retrieve", { id: customer.id });
  assert.equal(out.metadata.note, "key sk_live_[redacted]");
  assert.equal(redactCredentials(`a whsec_${"z".repeat(30)} b rk_test_****1234`), "a whsec_[redacted] b rk_test_[redacted]");
});

test("the production code reads no environment variables or process arguments", () => {
  const files: string[] = [];
  const walk = (dir: string) => readdirSync(dir).forEach((name) => (statSync(join(dir, name)).isDirectory() ? walk(join(dir, name)) : name.endsWith(".js") && files.push(join(dir, name))));
  walk(resolve(root, "dist/src"));
  for (const file of files) assert.ok(!/process\.(env|argv)/.test(readFileSync(file, "utf8")), file);
});

test("the packed tarball contains no key-shaped string, no tests, no vendored tarballs", () => {
  const out = mkdtempSync(join(tmpdir(), "appport-stripe-pack-"));
  try {
    const packed = JSON.parse(execFileSync("npm", ["pack", "--json", "--ignore-scripts", "--pack-destination", out], { cwd: root, encoding: "utf8", stdio: ["ignore", "pipe", "ignore"] })) as Array<{ filename: string; files: Array<{ path: string }> }>;
    const paths = packed[0]!.files.map((f) => f.path);
    assert.ok(paths.every((p) => p === "package.json" || p === "README.md" || p === "LICENSE" || p.startsWith("dist/src/")), paths.join(", "));
    execFileSync("tar", ["-xzf", join(out, packed[0]!.filename), "-C", out]);
    const files: string[] = [];
    const walk = (dir: string) => readdirSync(dir).forEach((name) => (statSync(join(dir, name)).isDirectory() ? walk(join(dir, name)) : files.push(join(dir, name))));
    walk(join(out, "package"));
    assert.equal(files.length, paths.length);
    // The one key-shaped literal allowed is the documented placeholder the sandbox proxy replaces (README).
    for (const file of files) assert.ok(!KEYISH.test(readFileSync(file, "utf8").replaceAll(PLACEHOLDER_KEY, "")), `${file} contains a key-shaped string`);
  } finally {
    rmSync(out, { recursive: true, force: true });
  }
});

// ── The real-mode suite's guard ──────────────────────────────────────────────────────────────────

test("real mode: selection, the placeholder key (DEC-5), and refusal of live keys with or without the flag", () => {
  assert.deepEqual(resolveRealMode({}).enabled, false);
  assert.deepEqual(resolveRealMode({ APPPORT_STRIPE_TEST_MODE: "1" }), { enabled: true, key: PLACEHOLDER_KEY, placeholder: true });
  assert.deepEqual(resolveRealMode({ APPPORT_STRIPE_TEST_MODE: "1", STRIPE_TEST_SECRET_KEY: "rk_test_abc" }), { enabled: true, key: "rk_test_abc", placeholder: false });
  for (const live of ["sk_live_abc", "rk_live_abc", "pk_test_abc", "whatever"]) {
    assert.throws(() => resolveRealMode({ STRIPE_TEST_SECRET_KEY: live }), RealModeRefused, `without the flag: ${live}`);
    assert.throws(() => resolveRealMode({ APPPORT_STRIPE_TEST_MODE: "1", STRIPE_TEST_SECRET_KEY: live }), RealModeRefused, `with the flag: ${live}`);
  }
  // A live key in any other variable stops a selected run (the suite never reads it, and never falls back to it).
  assert.throws(() => resolveRealMode({ APPPORT_STRIPE_TEST_MODE: "1", STRIPE_SECRET_KEY: "sk_live_abc" }), RealModeRefused);
  assert.throws(() => resolveRealMode({ APPPORT_STRIPE_TEST_MODE: "1", STRIPE_TEST_SECRET_KEY: "sk_test_ok", OTHER: "x rk_live_abc" }), RealModeRefused);
  try {
    resolveRealMode({ STRIPE_TEST_SECRET_KEY: "sk_live_secretvalue123" });
  } catch (error) {
    assert.ok(!String((error as Error).message).includes("secretvalue123"));
  }
});

test("real mode: the guarded connection refuses live keys, other hosts, and stops at the first live-mode answer", async () => {
  const sent: string[] = [];
  const answer = (body: unknown) => (async (url: string | URL | Request) => (sent.push(String(url)), new Response(JSON.stringify(body), { status: 200 }))) as typeof fetch;
  assert.throws(() => guardedConnection("sk_live_abc", createGuardedFetch(answer({}))), RealModeRefused);
  assert.throws(() => guardedConnection("rk_live_abc", createGuardedFetch(answer({}))), RealModeRefused);
  const guarded = createGuardedFetch(answer({ id: "cus_1", livemode: false }));
  await assert.rejects(guarded("https://api.stripe.com/v1/customers", { headers: { authorization: "Bearer sk_live_abc" } }), RealModeRefused);
  await assert.rejects(guarded("https://evil.example/v1/customers", { headers: { authorization: "Bearer sk_test_abc" } }), RealModeRefused);
  assert.equal(sent.length, 0);
  assert.equal((await guarded("https://api.stripe.com/v1/customers/cus_1", { headers: { authorization: `Bearer ${PLACEHOLDER_KEY}` } })).status, 200);
  // The proxy injected a live key: Stripe answers live objects. The run stops for good.
  const injectedLive = createGuardedFetch(answer({ object: "list", data: [{ id: "cus_1", livemode: true }] }));
  const connection = guardedConnection(PLACEHOLDER_KEY, injectedLive);
  await assert.rejects(connection.fetch({ url: "https://api.stripe.com/v1/customers" }), RealModeRefused);
  await assert.rejects(connection.fetch({ url: "https://api.stripe.com/v1/customers" }), /no further request/);
  assert.equal(injectedLive.state.liveSeen, true);
  // Through the provider: the harness gets the refusal, not a result.
  const h = await createStripeHarness({ connection });
  await assert.rejects(h.invoke("customers.retrieve", { id: "cus_1" }));
});

test("real mode: running or importing the suite with a live key refuses before any request, without printing it", () => {
  const suite = resolve(here, "stripe-test-mode.test.js");
  const noNetwork = `data:text/javascript,${encodeURIComponent('globalThis.fetch = () => { throw new Error("NETWORK USED"); };')}`;
  const live = (prefix: string) => `${prefix}_live_${randomBytes(12).toString("hex")}`;
  const base = { PATH: process.env.PATH ?? "", HOME: process.env.HOME ?? "" };
  const runs: Array<{ label: string; args: string[]; env: Record<string, string>; refused: boolean }> = [
    { label: "sk_live_ without the flag", args: ["--test", suite], env: { STRIPE_TEST_SECRET_KEY: live("sk") }, refused: true },
    { label: "rk_live_ with the flag", args: ["--test", suite], env: { APPPORT_STRIPE_TEST_MODE: "1", STRIPE_TEST_SECRET_KEY: live("rk") }, refused: true },
    { label: "a live key in another variable, with the flag", args: ["--test", suite], env: { APPPORT_STRIPE_TEST_MODE: "1", STRIPE_SECRET_KEY: live("sk") }, refused: true },
    { label: "imported directly, sk_live_", args: ["--input-type=module", "-e", `await import(${JSON.stringify(new URL(`file://${suite}`).href)})`], env: { STRIPE_TEST_SECRET_KEY: live("sk") }, refused: true },
    { label: "imported directly, rk_live_ with the flag", args: ["--input-type=module", "-e", `await import(${JSON.stringify(new URL(`file://${suite}`).href)})`], env: { APPPORT_STRIPE_TEST_MODE: "1", STRIPE_TEST_SECRET_KEY: live("rk") }, refused: true },
    { label: "not selected, no key", args: ["--test", suite], env: {}, refused: false }
  ];
  for (const run of runs) {
    const result = spawnSync(process.execPath, ["--import", noNetwork, ...run.args], { env: { ...base, ...run.env }, encoding: "utf8", timeout: 60_000 });
    const output = `${result.stdout}\n${result.stderr}`;
    assert.ok(!output.includes("NETWORK USED"), `${run.label}: no request is attempted`);
    for (const value of Object.values(run.env)) if (/_live_/.test(value)) assert.ok(!output.includes(value), `${run.label}: the key is not printed`);
    if (run.refused) {
      assert.notEqual(result.status, 0, run.label);
      assert.match(output, /Stripe real-mode suite refused/, run.label);
    } else {
      assert.equal(result.status, 0, `${run.label}: ${output.slice(-500)}`);
      assert.match(output, /APPPORT_STRIPE_TEST_MODE=1 is not set/);
    }
  }
});
