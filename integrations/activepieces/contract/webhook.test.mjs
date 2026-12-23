/** The 'Event Delivered' trigger against deliveries made and signed by the real `@appport/services` webhook service. */
import assert from "node:assert/strict";
import http from "node:http";
import { mkdtemp } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import test from "node:test";
import { appport, auth, store } from "./support.mjs";

const SERVICES = new URL("../../../dist/", import.meta.url);
const { createFeltDbRuntime, FeltDbWebhookAuditSink, FeltDbWebhookDeliveryStore, FeltDbWebhookEndpointStore, WebhookService } = await import(new URL("src/_internal.js", SERVICES));
const { LOCAL_DESTINATIONS, principal, TestCredentials, testGateway } = await import(new URL("tests/support/authority.js", SERVICES));

test("a delivery from @appport/services starts the flow, and only with the right secret", async (t) => {
  const received = [];
  const receiver = http.createServer(async (request, response) => {
    const chunks = [];
    for await (const chunk of request) chunks.push(chunk);
    received.push({ headers: request.headers, rawBody: Buffer.concat(chunks).toString("utf8") });
    response.end("{}");
  });
  await new Promise((r) => receiver.listen(0, "127.0.0.1", r));
  t.after(() => receiver.close());

  const runtime = createFeltDbRuntime({ mode: "local", namespace: "activepieces-contract", path: await mkdtemp(join(tmpdir(), "activepieces-contract-")) });
  const credentials = new TestCredentials();
  const signingCredentialRef = credentials.put("signing", "tenant-a", "whsec_contract");
  const service = new WebhookService({ endpointStore: new FeltDbWebhookEndpointStore(runtime.db), deliveryStore: new FeltDbWebhookDeliveryStore(runtime.db), auditSink: new FeltDbWebhookAuditSink(runtime.db), authority: testGateway(runtime.db, { credentials }), destinationPolicy: LOCAL_DESTINATIONS });
  const caller = principal({ principalId: "user-1", principalType: "api_key", tenantId: "tenant-a", credentialId: "key" });
  await service.createWebhookEndpoint({ tenantId: "tenant-a", url: `http://127.0.0.1:${receiver.address().port}/hook`, events: ["orders.held"], signingCredentialRef }, caller);
  const deliveries = await service.emitWebhookEvent({ tenantId: "tenant-a", type: "orders.held", payload: { orderId: "ord_1" } }, caller);
  for (const delivery of deliveries) assert.equal((await service.deliverWebhook("tenant-a", delivery.id)).success, true);
  assert.equal(received.length, 1);

  const run = (secret) => appport.triggers().event_delivered.run({ auth: auth("https://orders.example.com", "t", secret), propsValue: { events: ["orders.held"] }, store: store(), payload: { body: JSON.parse(received[0].rawBody), rawBody: received[0].rawBody, headers: received[0].headers, queryParams: {} } });
  const [event] = await run("whsec_contract");
  assert.equal(event.eventId, deliveries[0].eventId);
  assert.equal(event.event, "orders.held");
  assert.deepEqual(event.payload, { orderId: "ord_1" });
  assert.deepEqual(await run("whsec_other"), []);
});
