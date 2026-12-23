/**
 * Delivers the event log to webhook endpoints, signed the way `@appport/services` signs (`X-AppPort-Signature-V2`), so a
 * receiver cannot tell the two apart. In order, at least once: the position is stored after the endpoint answered 2xx.
 */
import { createHmac, randomUUID } from "node:crypto";
import { existsSync, readFileSync, writeFileSync } from "node:fs";
import { join } from "node:path";
import { setTimeout as sleep } from "node:timers/promises";

const readJson = (file, otherwise) => (existsSync(file) ? JSON.parse(readFileSync(file, "utf8")) : otherwise);

/** `endpoints.json` in `dir`: `[{ id, url, secret, events: ["station1.package.arrived"] }]`. It is read again before each round. */
export async function deliver({ dir, eventLog, signal, log }) {
  const file = join(dir, "delivered.json");
  const positions = readJson(file, {});
  const failures = {};
  while (!signal.aborted) {
    for (const endpoint of readJson(join(dir, "endpoints.json"), [])) {
      if ((failures[endpoint.id]?.until ?? 0) > Date.now()) continue;
      // An endpoint added later is told of what happens from then on.
      positions[endpoint.id] ??= eventLog.latest();
      for (const { cursor, event } of eventLog.read(positions[endpoint.id], 50).entries) {
        if (endpoint.events.includes(event.event.name) && !(await post(endpoint, event, signal))) {
          const count = (failures[endpoint.id]?.count ?? 0) + 1;
          failures[endpoint.id] = { count, until: Date.now() + Math.min(60_000, 500 * 2 ** count) };
          log(`delivery of ${event.eventId} to ${endpoint.id} failed (${count})`);
          break;
        }
        delete failures[endpoint.id];
        positions[endpoint.id] = cursor;
        writeFileSync(file, JSON.stringify(positions), { mode: 0o600 });
      }
    }
    await sleep(200, undefined, { signal }).catch(() => undefined);
  }
}

async function post({ url, secret }, event, signal) {
  const body = JSON.stringify({ id: `dlv_${randomUUID()}`, eventId: event.eventId, type: event.event.name, data: event.payload, timestamp: event.timestamp });
  const timestamp = new Date().toISOString();
  const headers = {
    "content-type": "application/json", "x-appport-event-id": event.eventId, "x-appport-timestamp": timestamp,
    "x-appport-signature-v2": createHmac("sha256", secret).update(`${timestamp}.${body}`).digest("hex"),
  };
  return fetch(url, { method: "POST", headers, body, redirect: "error", signal: AbortSignal.any([signal, AbortSignal.timeout(10_000)]) }).then((r) => r.ok, () => false);
}
