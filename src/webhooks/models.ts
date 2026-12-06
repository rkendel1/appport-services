import type { CredentialRef } from '../authority/credentials.js';
import type { DurablePrincipal } from '../authority/principal.js';

export type { DurablePrincipal };

export interface WebhookEndpoint {
  readonly id: string;
  readonly tenantId: string;
  readonly applicationId?: string;
  /** Destination bound at registration. Deliveries can only go here. */
  readonly url: string;
  readonly events: readonly string[];
  /** Signing credential held in AuthBoundry custody, bound to this destination. */
  readonly signingCredentialRef?: CredentialRef;
  readonly createdAt: string;
  readonly createdBy: string;
  readonly disabledAt?: string;
  readonly __version: number;
}

export type WebhookEndpointView = Omit<WebhookEndpoint, '__version'>;

export interface CreateWebhookEndpointInput {
  readonly tenantId?: string;
  readonly url: string;
  readonly events: readonly string[];
  /** credential-ref:<id> of the signing secret registered in AuthBoundry custody. */
  readonly signingCredentialRef: string;
  /** @deprecated Must equal the verified caller when supplied. */
  readonly createdBy?: string;
}

export interface DisableWebhookEndpointInput {
  readonly tenantId?: string;
  readonly id: string;
  /** @deprecated Must equal the verified caller when supplied. */
  readonly disabledBy?: string;
}

export type WebhookDeliveryStatus = 'pending' | 'delivering' | 'delivered' | 'retrying' | 'failed';

export interface WebhookDelivery {
  readonly id: string;
  readonly tenantId: string;
  /** Owning application (from 0.21.0). Deliveries created before it carry none. */
  readonly applicationId?: string;
  readonly endpointId: string;
  readonly eventId: string;
  readonly eventType: string;
  readonly payload: Record<string, unknown>;
  readonly status: WebhookDeliveryStatus;
  readonly attemptCount: number;
  readonly nextAttemptAt?: string;
  readonly createdAt: string;
  readonly lastAttemptAt?: string;
  readonly deliveredAt?: string;
  readonly lastStatusCode?: number;
  readonly lastError?: string;
  /** Principal that emitted the event. Every delivery attempt is authorized as this principal. */
  readonly principal?: DurablePrincipal;
  /** The principal that last replayed the delivery. Replay never changes `principal`. */
  readonly replayedBy?: string;
  readonly replayedAt?: string;
  readonly __version: number;
}

export type WebhookDeliveryView = Omit<WebhookDelivery, '__version'>;

export const WEBHOOK_DELIVERY_STATUSES: readonly WebhookDeliveryStatus[] = Object.freeze(['pending', 'delivering', 'delivered', 'retrying', 'failed']);

/** Filter for `webhooks.deliveries.read`. Always bounded. */
export interface WebhookDeliveryQuery {
  readonly endpointId?: string;
  readonly status?: WebhookDeliveryStatus;
  /** Default 50, at most 200. */
  readonly limit?: number;
}

export const DEFAULT_WEBHOOK_DELIVERY_PAGE = 50;
export const MAX_WEBHOOK_DELIVERY_PAGE = 200;

export interface WebhookEvent {
  readonly id: string;
  readonly tenantId: string;
  readonly type: string;
  readonly payload: Record<string, unknown>;
  readonly createdAt: string;
}

export interface EmitWebhookEventInput {
  readonly tenantId?: string;
  readonly type: string;
  readonly payload: Record<string, unknown>;
}

export interface WebhookAuditEvent {
  readonly id: string;
  readonly type:
    | 'webhook.endpoint.created'
    | 'webhook.endpoint.disabled'
    | 'webhook.delivery.created'
    | 'webhook.delivery.delivered'
    | 'webhook.delivery.failed'
    | 'webhook.delivery.denied'
    | 'webhook.delivery.replayed'
    | 'webhook.integration.registered'
    | 'webhook.inbound.accepted'
    | 'webhook.inbound.rejected'
    /** An event queued in a transaction (TransactionContext.queueWebhookDeliveries). */
    | 'webhook.event.emitted'
    | 'webhook.inbound.failed'
    | 'webhook.inbound.poisoned'
    | 'webhook.inbound.released'
    | 'webhook.integration.disabled'
    | 'webhook.integration.rotated';
  readonly endpointId?: string;
  readonly deliveryId?: string;
  readonly integrationId?: string;
  readonly tenantId: string;
  readonly principalId: string;
  readonly timestamp: string;
  readonly result: 'success' | 'failure';
  readonly reason?: string;
  /** The event's type, on the record a transaction writes (`webhook.event.emitted`). */
  readonly eventType?: string;
}

export interface WebhookDeliveryResult {
  readonly success: boolean;
  readonly statusCode?: number;
  readonly error?: string;
  /** Distinguishes authorization outcomes from provider outcomes. */
  readonly code?: 'DENIED' | 'AUTHORITY_UNAVAILABLE' | 'AUTHORIZATION_TIMEOUT' | 'INVALID_REQUEST' | 'PROVIDER_ERROR';
}

/** An inbound webhook source. The integration, not the webhook payload, is the executing principal. */
export interface WebhookIntegration {
  readonly id: string;
  readonly tenantId: string;
  readonly applicationId: string;
  readonly provider: string;
  /** Always integration:<provider>. */
  readonly principalId: string;
  readonly signingCredentialRef: CredentialRef;
  readonly createdAt: string;
  readonly createdBy: string;
  readonly disabledAt?: string;
  readonly __version: number;
}

export interface RegisterWebhookIntegrationInput {
  readonly tenantId?: string;
  readonly provider: string;
  readonly signingCredentialRef: string;
}

export interface InboundWebhookRequest {
  readonly integrationId: string;
  readonly headers: Readonly<Record<string, string | string[] | undefined>>;
  /**
   * Exact bytes received; the signature covers these. Pass the bytes (`Uint8Array`, e.g. a `Buffer`)
   * when you have them: a provider verifier is given them unchanged. A string is UTF-8 encoded.
   */
  readonly rawBody: string | Uint8Array;
}

export interface InboundWebhookEvent {
  readonly integrationId: string;
  readonly provider: string;
  /**
   * What the event is deduplicated on. AppPort's own scheme: `X-AppPort-Event-Id`. A provider
   * verifier: `<provider>:<the provider's event id>` (e.g. `stripe:evt_123`), as listed by
   * `listInboundEvents` and released by `retryInboundEvent`.
   */
  readonly eventId: string;
  /** ISO 8601: the signed timestamp (AppPort scheme), or the verifier's `occurredAt`. */
  readonly timestamp: string;
  readonly payload: unknown;
  /** Provider verifier only: the provider's own event id (`evt_123`). */
  readonly providerEventId?: string;
  /** Provider verifier only: the provider's own event type (`payment_intent.succeeded`). */
  readonly type?: string;
}

/**
 * An inbound delivery a provider verifier accepted. Mirrors `ProviderWebhookEvent` from
 * `@appport/core`'s `appport.provider/2` contract (RFC 0001 §8; rkendel1/appport branch
 * `claude/provider-contract-v2`), so a provider's `webhooks` declaration is a verifier here as is.
 */
export interface VerifiedInboundWebhookEvent {
  /** The provider's event id; the host deduplicates on `<provider>:<id>`. */
  readonly id: string;
  /** The provider's own event type, e.g. `payment_intent.succeeded`. */
  readonly type: string;
  /** ISO 8601. */
  readonly occurredAt: string;
  readonly payload: unknown;
}

/** Mirrors `@appport/core`'s `WebhookRefusalReason`. */
export type InboundWebhookRefusalReason = 'missing_header' | 'bad_signature' | 'stale_timestamp' | 'malformed';

/** Why a provider verifier did not accept a delivery (mirrors `@appport/core`'s `WebhookRefusal`). Nothing from the delivery is trusted. */
export interface InboundWebhookRefusal {
  readonly refused: true;
  readonly reason: InboundWebhookRefusalReason;
  readonly message: string;
}

/**
 * Verifies one provider's inbound deliveries in that provider's own signature format. The same
 * shape as `@appport/core`'s `ProviderWebhooks.verify` (an `appport.provider/2` provider's
 * `webhooks` object is accepted as is): `raw` is the body exactly as received, `headers` have
 * lower-case names, `secrets` is every signing secret the integration's credential currently holds
 * (more than one during a rotation; any of them is accepted), `now` is the host's clock. It answers
 * the event, or a refusal for a missing header, a bad signature, a timestamp outside the
 * provider's tolerance, or a malformed body; it never throws for a bad delivery. The host keeps the
 * durable intake around it: authorization, credential resolution, dedupe, claim/lease, poison and
 * operator retry.
 */
export interface InboundWebhookVerifier {
  verify(raw: Uint8Array, headers: Readonly<Record<string, string>>, secrets: readonly string[], now: Date): VerifiedInboundWebhookEvent | InboundWebhookRefusal | Promise<VerifiedInboundWebhookEvent | InboundWebhookRefusal>;
}

export interface InboundWebhookResult {
  readonly accepted: boolean;
  readonly eventId: string;
  readonly result?: unknown;
}
