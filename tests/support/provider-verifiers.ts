// Test fixtures, not provider packages: two inbound verifiers in the shape of @appport/core's
// `webhooks.verify` (appport.provider/2, RFC 0001 §8), each implementing a real provider's
// signature format closely enough to exercise the host's intake, and the matching signers.
import { createHmac, timingSafeEqual } from 'node:crypto';

import type { InboundWebhookRefusal, InboundWebhookVerifier, VerifiedInboundWebhookEvent } from '../../src/index.js';

const refuse = (reason: InboundWebhookRefusal['reason'], message: string): InboundWebhookRefusal => ({ refused: true, reason, message });
const hmacHex = (secret: string, ...parts: (string | Uint8Array)[]) => { const h = createHmac('sha256', secret); for (const part of parts) h.update(part); return h.digest('hex'); };
const sameHex = (a: string, b: string) => a.length === b.length && timingSafeEqual(Buffer.from(a, 'utf8'), Buffer.from(b, 'utf8'));
const json = (raw: Uint8Array): unknown => { try { return JSON.parse(Buffer.from(raw).toString('utf8')); } catch { return undefined; } };

/**
 * Stripe-style: `Stripe-Signature: t=<unix seconds>,v1=<hex>[,v1=<hex>…]`, each v1 an HMAC-SHA256 of
 * `<t>.<raw body>`; any v1 under any current secret verifies (Stripe sends one per active secret while
 * a secret is rolled). The signed timestamp must be within `toleranceSeconds` of the host's clock.
 * The event is the body: `{ id, type, created }`.
 */
export function stripeStyleVerifier(toleranceSeconds = 300): InboundWebhookVerifier {
  return {
    verify(raw, headers, secrets, now): VerifiedInboundWebhookEvent | InboundWebhookRefusal {
      const header = headers['stripe-signature'];
      if (!header) return refuse('missing_header', 'Stripe-Signature is required');
      const parts = header.split(',').map((part) => part.trim().split('='));
      const t = parts.find(([key]) => key === 't')?.[1];
      const signatures = parts.filter(([key]) => key === 'v1').map(([, value]) => value ?? '');
      if (!t || !/^\d+$/.test(t) || !signatures.length) return refuse('missing_header', 'Stripe-Signature needs t and v1');
      if (Math.abs(now.getTime() / 1000 - Number(t)) > toleranceSeconds) return refuse('stale_timestamp', 'signed timestamp is outside the tolerance');
      const valid = secrets.some((secret) => { const expected = hmacHex(secret, `${t}.`, raw); return signatures.some((signature) => sameHex(expected, signature)); });
      if (!valid) return refuse('bad_signature', 'no v1 signature matches');
      const body = json(raw) as { id?: unknown; type?: unknown; created?: unknown } | undefined;
      if (!body || typeof body.id !== 'string' || typeof body.type !== 'string' || typeof body.created !== 'number') return refuse('malformed', 'body is not a Stripe event');
      return { id: body.id, type: body.type, occurredAt: new Date(body.created * 1000).toISOString(), payload: body as never };
    },
  };
}

export function stripeStyleHeaders(raw: string | Uint8Array, secrets: readonly string[], at: Date): Record<string, string> {
  const t = Math.floor(at.getTime() / 1000);
  return { 'Stripe-Signature': [`t=${t}`, ...secrets.map((secret) => `v1=${hmacHex(secret, `${t}.`, raw)}`)].join(',') };
}

/**
 * GitHub-style: `X-Hub-Signature-256: sha256=<hex>`, an HMAC-SHA256 of the raw body; the delivery id
 * (`X-GitHub-Delivery`) is the event id and `X-GitHub-Event` its type. GitHub signs no timestamp, so
 * replay protection is the host's dedupe on `github:<delivery id>`; occurredAt is when it was verified.
 */
export function githubStyleVerifier(): InboundWebhookVerifier {
  return {
    verify(raw, headers, secrets, now): VerifiedInboundWebhookEvent | InboundWebhookRefusal {
      const signature = headers['x-hub-signature-256'];
      const delivery = headers['x-github-delivery'];
      const type = headers['x-github-event'];
      if (!signature || !delivery || !type) return refuse('missing_header', 'X-Hub-Signature-256, X-GitHub-Delivery and X-GitHub-Event are required');
      if (!signature.startsWith('sha256=')) return refuse('bad_signature', 'unsupported signature algorithm');
      if (!secrets.some((secret) => sameHex(`sha256=${hmacHex(secret, raw)}`, signature))) return refuse('bad_signature', 'signature does not match');
      const payload = json(raw);
      if (payload === undefined) return refuse('malformed', 'body is not JSON');
      return { id: delivery, type, occurredAt: now.toISOString(), payload: payload as never };
    },
  };
}

export function githubStyleHeaders(raw: string | Uint8Array, secret: string, delivery: string, event = 'push'): Record<string, string> {
  return { 'X-Hub-Signature-256': `sha256=${hmacHex(secret, raw)}`, 'X-GitHub-Delivery': delivery, 'X-GitHub-Event': event };
}
