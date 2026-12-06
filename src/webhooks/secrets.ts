import { createHmac, timingSafeEqual } from 'node:crypto';

// Webhook signing secrets live in AuthBoundry credential custody and are
// referenced by credential-ref. This module only computes and checks HMACs
// with material resolved for one authorized effect.

export function signWebhookPayload(secret: string, payload: string): string {
  return createHmac('sha256', secret).update(payload).digest('hex');
}

export function verifyWebhookSignature(secret: string, payload: string, signature: string): boolean {
  const expected = Buffer.from(signWebhookPayload(secret, payload), 'utf8');
  const actual = Buffer.from(signature, 'utf8');
  return expected.length === actual.length && timingSafeEqual(expected, actual);
}

/** Resolved credential values may be strings or objects carrying a signing secret. */
export function signingSecretValue(value: unknown): string {
  if (typeof value === 'string' && value.length > 0) return value;
  if (value && typeof value === 'object') {
    const candidate = (value as Record<string, unknown>).signingSecret ?? (value as Record<string, unknown>).secret;
    if (typeof candidate === 'string' && candidate.length > 0) return candidate;
  }
  throw new Error('Resolved credential does not contain a signing secret');
}

/**
 * Every signing secret a resolved inbound credential carries, current first. A credential holds
 * more than one during a rotation without downtime: a string array, or an object whose
 * `signingSecrets` is one (`{ signingSecrets: [next, previous] }`). Any of them verifies a delivery.
 * A single secret (string, `signingSecret`, `secret`) is a one-element list.
 */
export function signingSecretValues(value: unknown): readonly string[] {
  const list = Array.isArray(value) ? value : value && typeof value === 'object' && Array.isArray((value as Record<string, unknown>).signingSecrets) ? (value as { signingSecrets: unknown[] }).signingSecrets : undefined;
  if (list) {
    const secrets = list.filter((entry): entry is string => typeof entry === 'string' && entry.length > 0);
    if (!secrets.length || secrets.length !== list.length) throw new Error('Resolved credential\'s signing secrets must be non-empty strings');
    return secrets;
  }
  return [signingSecretValue(value)];
}
