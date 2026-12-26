import { randomUUID } from 'node:crypto';

import type { ResolvedSecret, ScopedSecretsResolver, SecretReference } from '../secrets/index.js';
import { SecretError } from '../secrets/errors.js';
import { isSecretCustody, type SecretCustody, type SecretCustodyStatus, type SecretCustodyWriteResult } from '../secrets/protocol.js';
import type { ServiceAuthorizationDecision, ServiceAuthorizationRequest, ServiceAuthorizer } from './authorizer.js';
import { assertExecutionContext, mintExecutionContext, resourceUri, type ServiceExecutionContext, type ServiceResource } from './context.js';
import { enforceCredential } from './credential-binding.js';
import { credentialReference, type CredentialRef } from './credentials.js';
import { ServiceAuthorityError, isServiceAuthorityError } from './errors.js';
import type { EffectEvidence, EffectEvidenceStore } from './evidence.js';
import { getServiceCapability, type ServiceCapability } from './manifest.js';
import { mintServicePrincipal, mintVerifiedPrincipal, requireVerifiedPrincipal, type DurablePrincipal, type PrincipalClaims, type VerifiedPrincipal } from './principal.js';

const DEFAULT_AUTHORIZATION_TIMEOUT_MS = 5_000;
const CONTEXT_TTL_MS = 60_000;

export interface ServiceGatewayOptions {
  /** Application this gateway enforces for. Requests from other applications are denied. */
  readonly application: string;
  /** AuthBoundry client. Without one every protected operation fails with AUTHORITY_UNAVAILABLE. */
  readonly authorizer?: ServiceAuthorizer;
  /**
   * Credential custody. A resolver only resolves; a `SecretCustody` (see
   * `isSecretCustody`) can also store values and report status. Without one no
   * provider credential can be resolved.
   */
  readonly credentials?: ScopedSecretsResolver | SecretCustody;
  readonly evidence: EffectEvidenceStore;
  readonly authorizationTimeoutMs?: number;
  readonly now?: () => Date;
  /**
   * Capabilities declared by registered extensions (`createServices({ extensions })`). They are
   * authorized exactly like the static manifest's: same AuthBoundry decision, same evidence. They
   * may not reuse a manifest name.
   */
  readonly extensionCapabilities?: readonly ServiceCapability[];
  /**
   * Capabilities contributed by the integration host (`createServices({ integrations })`): its
   * management operations (`service: "integrations"`, `integrations.<operation>`) and each registered
   * provider's operations (`service: "provider:<id>"`, `<id>.<operation>`). Authorized exactly like
   * the manifest's: same AuthBoundry decision, same evidence. Never invocable through the static
   * dispatcher; they may not reuse a manifest or extension name.
   */
  readonly integrationCapabilities?: readonly ServiceCapability[];
  /**
   * The application's service principal: the identity jobs and schedules
   * enqueued with `runAs: "service"` run as (instead of the principal that
   * enqueued them). Explicit: without it, service-run work is refused. It is
   * authorized by AuthBoundry like any principal (subject `{ kind: "service",
   * id: principalId }`, `verified_by: "service"`), so it can do only what the
   * application's policy grants it; it is not an administrator.
   */
  readonly servicePrincipal?: ServicePrincipalOptions;
}

export interface ServicePrincipalOptions {
  /** Stable id of the application's service principal, for example `service:meetings`. */
  readonly principalId: string;
}

export interface ExecuteOptions {
  readonly service: string;
  readonly provider?: string;
  readonly credentialRef?: CredentialRef;
  readonly requestId?: string;
}

export interface EffectTools {
  /** Resolve a credential through AuthBoundry custody for this authorized effect only. */
  withCredential<T>(ref: CredentialRef, purpose: string, use: (secret: ResolvedSecret) => T | Promise<T>): Promise<T>;
  /**
   * Hand a value to the host's custody for this authorized effect only
   * (`credential.store`). The value is never returned, recorded, or kept.
   * Evidence records the reference and the stored version.
   */
  storeCredential(ref: CredentialRef, value: string, options: CredentialCustodyOptions): Promise<SecretCustodyWriteResult>;
  /** Whether custody holds material for the authorized reference, without revealing it. */
  credentialStatus(ref: CredentialRef, options?: Omit<CredentialCustodyOptions, 'kind'>): Promise<SecretCustodyStatus>;
  /** Remove the authorized reference's material from the host's custody (`credential.remove`). */
  removeCredential(ref: CredentialRef, options: CredentialCustodyOptions): Promise<void>;
}

export interface CredentialCustodyOptions {
  readonly purpose: string;
  readonly provider?: string;
  readonly kind?: string;
}

/**
 * Policy Enforcement Point for every protected service operation.
 *
 * Order is fixed: validate request, require a verified principal, enforce
 * tenant/application ownership, re-validate the principal's credential
 * (API keys: live, unexpired, within its restrictions), ask AuthBoundry, then (only when allowed) resolve credentials and perform the
 * effect, recording durable evidence. Nothing here caches grants,
 * decisions, delegation status, or credential validity.
 */
export class ServiceGateway {
  readonly application: string;
  private readonly authorizer?: ServiceAuthorizer;
  private readonly credentials?: ScopedSecretsResolver | SecretCustody;
  private readonly evidence: EffectEvidenceStore;
  private readonly timeoutMs: number;
  private readonly now: () => Date;
  private readonly extensionCapabilities: ReadonlyMap<string, ServiceCapability>;
  private readonly servicePrincipalId?: string;

  constructor(options: ServiceGatewayOptions) {
    if (!options.application?.trim()) throw new Error('ServiceGateway requires an application');
    this.application = options.application;
    this.authorizer = options.authorizer;
    this.credentials = options.credentials;
    this.evidence = options.evidence;
    this.timeoutMs = options.authorizationTimeoutMs ?? DEFAULT_AUTHORIZATION_TIMEOUT_MS;
    this.now = options.now ?? (() => new Date());
    const extensions = new Map<string, ServiceCapability>();
    for (const capability of options.extensionCapabilities ?? []) {
      if (getServiceCapability(capability.name) || extensions.has(capability.name)) {
        throw new Error(`Extension capability "${capability.name}" is already declared`);
      }
      // Only declarations made by extensionCapabilities(): namespaced by their extension, never invocable.
      const namespace = capability.service?.startsWith('extension:') ? capability.service.slice('extension:'.length) : '';
      if (!namespace || !capability.name.startsWith(`${namespace}.`) || capability.invocable !== false || capability.authorization?.required !== true) {
        throw new Error(`Extension capability "${capability.name}" must come from a defined extension (extension:<id>, <id>.<name>, not invocable, authorization required)`);
      }
      extensions.set(capability.name, Object.freeze({ ...capability, authorization: Object.freeze({ ...capability.authorization }) }));
    }
    for (const capability of options.integrationCapabilities ?? []) {
      if (getServiceCapability(capability.name) || extensions.has(capability.name)) {
        throw new Error(`Integration capability "${capability.name}" is already declared${capability.service?.startsWith('provider:') && extensions.has(capability.name) ? `, by ${extensions.get(capability.name)!.service}: install one provider of it` : ''}`);
      }
      const service = capability.service ?? '';
      const namespace = service === 'integrations' ? 'integrations' : service.startsWith('provider:') ? service.slice('provider:'.length) : '';
      const contractNamed = service.startsWith('provider:') && capability.operation === capability.name;
      if (!namespace || !(contractNamed || capability.name.startsWith(`${namespace}.`)) || capability.invocable !== false || capability.authorization?.required !== true) {
        throw new Error(`Integration capability "${capability.name}" must come from the integration host (integrations or provider:<id>, <namespace>.<name> or a contract's own name, not invocable, authorization required)`);
      }
      extensions.set(capability.name, Object.freeze({ ...capability, authorization: Object.freeze({ ...capability.authorization }) }));
    }
    this.extensionCapabilities = extensions;
    if (options.servicePrincipal !== undefined) {
      const id = options.servicePrincipal?.principalId;
      if (typeof id !== 'string' || !/^[A-Za-z0-9][A-Za-z0-9._:@/-]{0,199}$/.test(id)) throw new Error('servicePrincipal.principalId must be a non-empty identifier');
      this.servicePrincipalId = id;
    }
  }

  /** The configured service principal id, or undefined when service-run work is not enabled. */
  get servicePrincipalConfigured(): string | undefined {
    return this.servicePrincipalId;
  }

  /**
   * Mint the application's service principal for one tenant (a job run).
   * Refuses (INVALID_REQUEST) when no service principal is configured.
   */
  servicePrincipal(tenantId: string, run: { readonly runId?: string; readonly enqueuedBy?: string } = {}): VerifiedPrincipal {
    if (!this.servicePrincipalId) {
      throw new ServiceAuthorityError('INVALID_REQUEST', 'No service principal is configured; pass createServices({ servicePrincipal: { principalId } }) to run work as the application', { reason: 'service_principal_unconfigured' });
    }
    return mintServicePrincipal({ principalId: this.servicePrincipalId, tenantId, applicationId: this.application, ...run });
  }

  /** A capability this gateway enforces: the static manifest's, or one a registered extension declared. */
  capability(name: string): ServiceCapability | undefined {
    return getServiceCapability(name) ?? this.extensionCapabilities.get(name);
  }

  /** Brand identity claims produced by a trusted host authentication adapter. */
  identify(claims: PrincipalClaims | null | undefined): VerifiedPrincipal | null {
    if (!claims) return null;
    // Minting copies identity fields only; any scopes on host claims are dropped.
    if (claims.applicationId && claims.applicationId !== this.application) {
      throw new ServiceAuthorityError('DENIED', 'Identity belongs to a different application', { reason: 'application_mismatch' });
    }
    // A credential-bound identity is minted only by API-key authentication, which binds the live
    // credential so every effect re-checks revocation and restrictions. A host-asserted credentialId
    // would carry the credential's name without that check.
    if ((claims as { credentialId?: unknown }).credentialId !== undefined) {
      throw new ServiceAuthorityError('DENIED', 'A credential-bound identity must come from API-key authentication', { reason: 'credential_claim_refused' });
    }
    // The service principal is minted only for service-run jobs; a host cannot assert it.
    if (this.servicePrincipalId !== undefined && claims.principalId === this.servicePrincipalId) {
      throw new ServiceAuthorityError('DENIED', 'The application service principal cannot be asserted by a host', { reason: 'service_principal_claim_refused' });
    }
    return mintVerifiedPrincipal(claims, 'host');
  }

  /** Ask AuthBoundry and return a single-use execution context. Does not perform or record an effect. */
  async authorize(capabilityName: string, principalInput: unknown, resource: ServiceResource, requestId: string = randomUUID()): Promise<ServiceExecutionContext> {
    const capability = this.capability(capabilityName);
    if (!capability) throw new ServiceAuthorityError('INVALID_REQUEST', `Capability "${capabilityName}" is not declared in the service capability manifest`);
    if (resource?.type !== capability.authorization.resource) {
      throw new ServiceAuthorityError('INVALID_REQUEST', `Capability "${capability.name}" applies to ${capability.authorization.resource} resources, not ${String(resource?.type)}`, { capability: capability.name });
    }
    const principal = requireVerifiedPrincipal(principalInput);
    this.assertOwnership(principal, resource, capabilityName);
    // A key's restrictions and lifecycle can only deny; AuthBoundry still decides.
    await enforceCredential(principal, capability.name, resource);
    const uri = resourceUri(this.application, resource);
    const request: ServiceAuthorizationRequest = {
      request_id: requestId,
      subject: { kind: principal.principalType, id: principal.principalId },
      tenant_id: resource.tenantId,
      application_id: this.application,
      capability: capability.name,
      capability_version: capability.version,
      resource: { uri, ...(resource.attributes ? { attributes: { ...resource.attributes } } : {}) },
      context: {
        timestamp: this.now().getTime(),
        execution_id: requestId,
        verified_by: principal.verifiedBy,
        ...(principal.delegationId ? { delegation_id: principal.delegationId } : {}),
        ...(principal.runId ? { run_id: principal.runId } : {}),
        ...(principal.credentialId ? { credential_id: principal.credentialId } : {}),
        ...(principal.enqueuedBy ? { enqueued_by: principal.enqueuedBy } : {}),
      },
    };
    const decision = await this.decide(request);
    if (decision.allowed !== true) {
      throw new ServiceAuthorityError('DENIED', `AuthBoundry denied ${capability.name}${decision.reason ? ` (${decision.reason})` : ''}`, { capability: capability.name, decisionId: decision.decision_id, reason: decision.reason, principalId: principal.principalId });
    }
    return mintExecutionContext({
      application: this.application,
      tenantId: resource.tenantId,
      principal,
      capability: capability.name,
      capabilityVersion: capability.version,
      requestId,
      resource,
      resourceUri: uri,
      authorization: {
        decision: 'allow',
        decisionId: decision.decision_id,
        decidedAt: this.now().toISOString(),
        ...(decision.policy_version ? { policyVersion: decision.policy_version } : {}),
        ...(decision.reason ? { reason: decision.reason } : {}),
      },
      expiresAt: new Date(this.now().getTime() + CONTEXT_TTL_MS).toISOString(),
    });
  }

  /**
   * Authorize and perform one effect. Denials and authority failures are
   * recorded without executing; successful and failed effects are recorded
   * with their outcome.
   */
  async execute<T>(capabilityName: string, principalInput: unknown, resource: ServiceResource, options: ExecuteOptions, effect: (context: ServiceExecutionContext, tools: EffectTools) => Promise<T>): Promise<T> {
    const requestId = options.requestId ?? randomUUID();
    const startedAt = this.now().toISOString();
    let context: ServiceExecutionContext;
    try {
      context = await this.authorize(capabilityName, principalInput, resource, requestId);
    } catch (error) {
      await this.recordRefusal(capabilityName, principalInput, resource, options, requestId, startedAt, error);
      throw error;
    }
    return this.run(context, options, effect, startedAt);
  }

  /** Perform an effect under an already-issued context (used by transactions and job runs). */
  async run<T>(contextInput: ServiceExecutionContext, options: ExecuteOptions, effect: (context: ServiceExecutionContext, tools: EffectTools) => Promise<T>, startedAt = this.now().toISOString()): Promise<T> {
    const context = assertExecutionContext(contextInput, contextInput?.capability, undefined, this.now());
    const evidenceId = randomUUID();
    await this.evidence.record(this.evidenceFor(context, options, evidenceId, startedAt, 'started'));
    const resolvedRefs: CredentialRef[] = [];
    const stored: { version?: number } = {};
    const tools: EffectTools = {
      withCredential: (ref, purpose, use) => {
        resolvedRefs.push(ref);
        return this.withCredential(context, ref, purpose, use, options.provider);
      },
      storeCredential: async (ref, value, custodyOptions) => {
        resolvedRefs.push(ref);
        const result = await this.storeCredential(context, ref, value, custodyOptions);
        stored.version = result.version;
        return result;
      },
      credentialStatus: (ref, custodyOptions) => {
        resolvedRefs.push(ref);
        return this.credentialStatus(context, ref, { purpose: custodyOptions?.purpose ?? context.capability, ...(custodyOptions?.provider ? { provider: custodyOptions.provider } : {}) });
      },
      removeCredential: (ref, custodyOptions) => {
        resolvedRefs.push(ref);
        return this.removeCredential(context, ref, custodyOptions);
      },
    };
    try {
      const result = await effect(context, tools);
      await this.evidence.complete(evidenceId, { outcome: 'succeeded', completedAt: this.now().toISOString(), ...refUpdate(options, resolvedRefs), ...(stored.version !== undefined ? { credentialVersion: stored.version } : {}) });
      return result;
    } catch (error) {
      const outcome = isServiceAuthorityError(error)
        ? (error.code === 'PROVIDER_ERROR' ? 'provider_error' : error.code === 'DENIED' ? 'denied' : 'failed')
        : 'failed';
      await this.evidence.complete(evidenceId, {
        outcome,
        completedAt: this.now().toISOString(),
        failureCode: isServiceAuthorityError(error) ? error.code : 'EFFECT_FAILED',
        ...refUpdate(options, resolvedRefs),
      }).catch(() => undefined);
      throw error;
    }
  }

  /** Record evidence for an effect already committed atomically elsewhere (transactions). */
  evidenceFor(context: ServiceExecutionContext, options: ExecuteOptions, id: string, startedAt: string, outcome: EffectEvidence['outcome']): EffectEvidence {
    return {
      id,
      application: context.application,
      tenantId: context.tenantId,
      principalId: context.principal.principalId,
      principalType: context.principal.principalType,
      ...(effectiveDelegation(context) ? { delegationId: effectiveDelegation(context) } : {}),
      ...(context.principal.runId ? { runId: context.principal.runId } : {}),
      ...(context.principal.enqueuedBy ? { enqueuedBy: context.principal.enqueuedBy } : {}),
      capability: context.capability,
      capabilityVersion: context.capabilityVersion,
      resource: context.resourceUri,
      decision: 'allow',
      decisionId: context.authorization.decisionId,
      ...(options.credentialRef ? { credentialRef: options.credentialRef } : {}),
      service: options.service,
      ...(options.provider ? { provider: options.provider } : {}),
      requestId: context.requestId,
      startedAt,
      ...(outcome === 'started' ? {} : { completedAt: startedAt }),
      outcome,
    };
  }

  /**
   * Resolve a credential through AuthBoundry custody. Only callable with a
   * live execution context: credential access never precedes authorization.
   */
  async withCredential<T>(contextInput: ServiceExecutionContext, ref: CredentialRef, purpose: string, use: (secret: ResolvedSecret) => T | Promise<T>, provider?: string): Promise<T> {
    const context = assertExecutionContext(contextInput, contextInput?.capability, undefined, this.now());
    // A context resolves only the credentials it was authorized for: the resource's credentialRef, and the
    // OAuth client credential AuthBoundry saw as clientCredentialRef (an integration's token exchange needs both).
    if (!authorizedRef(context, ref)) {
      throw new ServiceAuthorityError('DENIED', 'Credential reference was not part of the authorized resource', { capability: context.capability, decisionId: context.authorization.decisionId, reason: 'credential_not_authorized' });
    }
    if (!this.credentials) throw new ServiceAuthorityError('AUTHORITY_UNAVAILABLE', 'No AuthBoundry credential resolver is configured', { capability: context.capability });
    const reference: SecretReference = credentialReference(ref, context.tenantId, provider);
    const marker = { failed: false as boolean, error: undefined as unknown };
    try {
      return await this.credentials.withSecret({
        reference,
        context: { tenantId: context.tenantId, principalId: context.principal.principalId, purpose, authorizationRef: context.authorization.decisionId },
      }, async (secret) => {
        try {
          return await use(secret);
        } catch (error) {
          marker.failed = true;
          marker.error = error;
          throw error;
        }
      });
    } catch (error) {
      if (marker.failed) throw marker.error;
      throw mapCredentialFailure(error, context.capability);
    }
  }

  /** The host's custody, when it can store values and report status. */
  get custody(): SecretCustody | undefined {
    return isSecretCustody(this.credentials) ? this.credentials : undefined;
  }

  /**
   * Store a value through the host's custody under a live execution context
   * for that reference. Refuses (CUSTODY_READ_ONLY) when the custody is
   * resolver-only or reports the reference as not writable. Failures are
   * mapped to fixed messages: nothing the host raises reaches the caller, so
   * the value cannot be echoed back.
   */
  async storeCredential(contextInput: ServiceExecutionContext, ref: CredentialRef, value: string, options: CredentialCustodyOptions): Promise<SecretCustodyWriteResult> {
    const context = this.custodyContext(contextInput, ref);
    const custody = this.requireWritableCustody(context);
    const reference = custodyReference(ref, context.tenantId, options);
    const access = { tenantId: context.tenantId, principalId: context.principal.principalId, purpose: options.purpose, authorizationRef: context.authorization.decisionId };
    let status: SecretCustodyStatus;
    try {
      status = await custody.status({ reference, context: access });
    } catch (error) {
      throw mapCredentialFailure(error, context.capability, true);
    }
    if (status?.writable !== true) throw readOnly(context.capability, status?.location);
    let result: SecretCustodyWriteResult;
    try {
      result = await custody.store({ reference, value, context: access });
    } catch (error) {
      throw mapCredentialFailure(error, context.capability, true);
    }
    if (!result || !Number.isInteger(result.version) || result.version < 1 || typeof result.storedAt !== 'string') {
      throw new ServiceAuthorityError('AUTHORITY_UNAVAILABLE', 'Credential custody returned an invalid store result', { capability: context.capability, reason: 'invalid_store_result' });
    }
    // Only these two fields leave custody; anything else the host returned is dropped.
    return { version: result.version, storedAt: result.storedAt };
  }

  /** Ask the host's custody whether material exists for the authorized reference. */
  async credentialStatus(contextInput: ServiceExecutionContext, ref: CredentialRef, options: Omit<CredentialCustodyOptions, 'kind'>): Promise<SecretCustodyStatus> {
    const context = this.custodyContext(contextInput, ref);
    const custody = this.custody;
    if (!custody) throw readOnly(context.capability, undefined, !this.credentials);
    try {
      const status = await custody.status({
        reference: custodyReference(ref, context.tenantId, options),
        context: { tenantId: context.tenantId, principalId: context.principal.principalId, purpose: options.purpose, authorizationRef: context.authorization.decisionId },
      });
      return safeStatus(status);
    } catch (error) {
      throw mapCredentialFailure(error, context.capability, true);
    }
  }

  /**
   * Remove material for the authorized reference from the host's custody
   * (`credential.remove`). Refuses (CUSTODY_READ_ONLY) when custody has no
   * `remove` or reports the reference as not writable.
   */
  async removeCredential(contextInput: ServiceExecutionContext, ref: CredentialRef, options: CredentialCustodyOptions): Promise<void> {
    const context = this.custodyContext(contextInput, ref);
    const custody = this.requireWritableCustody(context);
    if (typeof custody.remove !== 'function') throw readOnly(context.capability);
    const reference = custodyReference(ref, context.tenantId, options);
    const access = { tenantId: context.tenantId, principalId: context.principal.principalId, purpose: options.purpose, authorizationRef: context.authorization.decisionId };
    let status: SecretCustodyStatus;
    try {
      status = await custody.status({ reference, context: access });
    } catch (error) {
      throw mapCredentialFailure(error, context.capability, true);
    }
    if (status?.writable !== true) throw readOnly(context.capability, status?.location);
    try {
      await custody.remove({ reference, context: access });
    } catch (error) {
      throw mapCredentialFailure(error, context.capability, true);
    }
  }

  private custodyContext(contextInput: ServiceExecutionContext, ref: CredentialRef): ServiceExecutionContext {
    const context = assertExecutionContext(contextInput, contextInput?.capability, undefined, this.now());
    // Custody writes are limited to the resource's own credentialRef: a client credential is only ever read.
    if (context.resource.attributes?.credentialRef !== ref) {
      throw new ServiceAuthorityError('DENIED', 'Credential reference was not part of the authorized resource', { capability: context.capability, decisionId: context.authorization.decisionId, reason: 'credential_not_authorized' });
    }
    return context;
  }

  private requireWritableCustody(context: ServiceExecutionContext): SecretCustody {
    const custody = this.custody;
    if (!custody) throw readOnly(context.capability, undefined, !this.credentials);
    return custody;
  }

  /**
   * A durable principal (on a job, schedule, or delivery) is identity only if
   * it is bound to allow-evidence of the authorized effect that created it.
   * A record written any other way is not honoured.
   */
  async attest(durable: DurablePrincipal | undefined, creatingCapabilities: readonly string[]): Promise<void> {
    if (!durable?.authorizedBy) {
      throw new ServiceAuthorityError('DENIED', 'Durable principal is not bound to an AuthBoundry decision', { reason: 'unattested_principal' });
    }
    const rows = await this.evidence.findByDecision(durable.authorizedBy);
    const attested = rows.some((row) => row.decision === 'allow'
      && row.application === this.application
      && row.tenantId === durable.tenantId
      && row.principalId === durable.principalId
      && row.principalType === durable.principalType
      && (row.delegationId ?? undefined) === (durable.delegationId ?? undefined)
      && creatingCapabilities.includes(row.capability)
      && (row.outcome === 'started' || row.outcome === 'succeeded'));
    if (!attested) {
      throw new ServiceAuthorityError('DENIED', 'Durable principal does not match an authorized effect', { reason: 'unattested_principal', decisionId: durable.authorizedBy });
    }
  }

  private assertOwnership(principal: VerifiedPrincipal, resource: ServiceResource, capability: string): void {
    if (!resource.tenantId || principal.tenantId !== resource.tenantId) {
      throw new ServiceAuthorityError('DENIED', 'Cross-tenant service operation denied', { capability, reason: 'tenant_mismatch' });
    }
    if (principal.applicationId && principal.applicationId !== this.application) {
      throw new ServiceAuthorityError('DENIED', 'Principal belongs to a different application', { capability, reason: 'application_mismatch' });
    }
  }

  private async decide(request: ServiceAuthorizationRequest): Promise<ServiceAuthorizationDecision> {
    const authorizer = this.authorizer;
    if (!authorizer) {
      throw new ServiceAuthorityError('AUTHORITY_UNAVAILABLE', 'No AuthBoundry authorizer is configured; service effects are disabled', { capability: request.capability });
    }
    const controller = new AbortController();
    let timer: NodeJS.Timeout | undefined;
    // A late answer after the timeout settles nothing: the race has already
    // rejected and the decision promise's result is discarded.
    const timeout = new Promise<never>((_resolve, reject) => {
      timer = setTimeout(() => {
        controller.abort();
        reject(new ServiceAuthorityError('AUTHORIZATION_TIMEOUT', `AuthBoundry did not decide ${request.capability} within ${this.timeoutMs}ms`, { capability: request.capability }));
      }, this.timeoutMs);
    });
    const decision = (async () => {
      try {
        return await authorizer.authorize(request, { signal: controller.signal });
      } catch (error) {
        if (isServiceAuthorityError(error)) throw error;
        throw new ServiceAuthorityError('AUTHORITY_UNAVAILABLE', 'AuthBoundry authorization failed', { capability: request.capability });
      }
    })();
    try {
      const result = await Promise.race([decision, timeout]);
      validateDecision(request, result);
      return result;
    } finally {
      clearTimeout(timer);
      decision.catch(() => undefined);
    }
  }

  private async recordRefusal(capability: string, principalInput: unknown, resource: ServiceResource, options: ExecuteOptions, requestId: string, startedAt: string, error: unknown): Promise<void> {
    if (!isServiceAuthorityError(error) || error.code === 'INVALID_REQUEST' || error.code === 'UNAUTHENTICATED') return;
    const principal = principalInput as VerifiedPrincipal;
    await this.evidence.record({
      id: randomUUID(),
      application: this.application,
      tenantId: resource.tenantId,
      principalId: principal.principalId,
      principalType: principal.principalType,
      ...(principal.delegationId ? { delegationId: principal.delegationId } : {}),
      ...(principal.runId ? { runId: principal.runId } : {}),
      ...(principal.enqueuedBy ? { enqueuedBy: principal.enqueuedBy } : {}),
      capability,
      capabilityVersion: this.capability(capability)?.version ?? 0,
      resource: resourceUri(this.application, resource),
      decision: error.details.decisionId ? 'deny' : 'none',
      ...(error.details.decisionId ? { decisionId: error.details.decisionId } : {}),
      service: options.service,
      ...(options.provider ? { provider: options.provider } : {}),
      requestId,
      startedAt,
      completedAt: this.now().toISOString(),
      outcome: 'denied',
      failureCode: error.code,
    }).catch(() => undefined);
  }
}

function authorizedRef(context: ServiceExecutionContext, ref: CredentialRef): boolean {
  const attributes = context.resource.attributes;
  return attributes?.credentialRef === ref
    || (attributes?.clientCredentialRef !== undefined && attributes.clientCredentialRef === ref)
    || (attributes?.signingCredentialRef !== undefined && attributes.signingCredentialRef === ref);
}

/** Delegation bound by an authorized request: an explicit resource attribute, else the principal's own. */
function effectiveDelegation(context: ServiceExecutionContext): string | undefined {
  return context.resource.attributes?.delegationId ?? context.principal.delegationId;
}

function custodyReference(ref: CredentialRef, tenantId: string, options: { readonly provider?: string; readonly kind?: string }): SecretReference {
  return { ...credentialReference(ref, tenantId, options.provider), ...(options.kind ? { kind: options.kind } : {}) };
}

/** Keep only the documented, non-secret status fields. */
function safeStatus(status: SecretCustodyStatus): SecretCustodyStatus {
  const state = status?.state;
  if (state !== 'set' && state !== 'missing' && state !== 'revoked') {
    throw new ServiceAuthorityError('AUTHORITY_UNAVAILABLE', 'Credential custody returned an invalid status', { reason: 'invalid_status' });
  }
  return {
    state,
    ...(Number.isInteger(status.version) ? { version: status.version } : {}),
    ...(typeof status.updatedAt === 'string' ? { updatedAt: status.updatedAt } : {}),
    ...(typeof status.location === 'string' ? { location: status.location } : {}),
    writable: status.writable === true,
  };
}

/** A host-supplied code is echoed only when it looks like one (a short snake_case word). */
function safeCode(value: unknown): value is string {
  return typeof value === 'string' && /^[a-z][a-z0-9_]{0,63}$/.test(value);
}

function readOnly(capability: string, location?: string, none = false): ServiceAuthorityError {
  const message = none
    ? 'No credential custody is configured on this host, so a value cannot be stored here. Configure a SecretCustody (createServices({ credentials })), or store the credential where the host keeps credentials and attach its credential-ref.'
    : location
      ? `This environment's credential comes from the host (${location}) and cannot be changed here; set it there.`
      : 'This host\'s credential custody is read-only: it resolves credentials but cannot store them. Store the value where the host keeps credentials (for example its secret manager or environment), or give createServices a SecretCustody.';
  return new ServiceAuthorityError('CUSTODY_READ_ONLY', message, { capability, reason: none ? 'custody_unconfigured' : 'custody_read_only' });
}

function refUpdate(options: ExecuteOptions, resolved: readonly CredentialRef[]): { credentialRef?: CredentialRef } {
  const ref = options.credentialRef ?? resolved[0];
  return ref ? { credentialRef: ref } : {};
}

function validateDecision(request: ServiceAuthorizationRequest, decision: ServiceAuthorizationDecision): void {
  const valid = decision
    && typeof decision.decision_id === 'string' && decision.decision_id.length > 0
    && typeof decision.allowed === 'boolean'
    && decision.capability === request.capability
    && decision.tenant_id === request.tenant_id
    && decision.application_id === request.application_id
    && decision.subject?.id === request.subject.id
    && decision.resource?.uri === request.resource.uri;
  if (!valid) {
    throw new ServiceAuthorityError('AUTHORITY_UNAVAILABLE', 'AuthBoundry returned a decision that does not match the request', { capability: request.capability });
  }
}

function mapCredentialFailure(error: unknown, capability: string, custodyWrite = false): ServiceAuthorityError {
  // On the write path even a ServiceAuthorityError from the host is rebuilt
  // from its code: the host's message could contain the value.
  if (isServiceAuthorityError(error)) {
    if (!custodyWrite) return error;
    if (error.code === 'CUSTODY_READ_ONLY') return readOnly(capability);
    return new ServiceAuthorityError(error.code, `Credential custody refused the request (${error.code})`, { capability, ...(safeCode(error.details.reason) ? { reason: error.details.reason } : {}) });
  }
  const raw = error instanceof SecretError ? error.code : undefined;
  const code = custodyWrite && !safeCode(raw) ? undefined : raw;
  switch (code) {
    case 'secret_resolution_denied':
    case 'tenant_mismatch':
    case 'provider_mismatch':
      return new ServiceAuthorityError('DENIED', 'Credential resolution denied by AuthBoundry', { capability, reason: code });
    case 'secret_revoked':
    case 'secret_inactive':
    case 'secret_expired':
      return new ServiceAuthorityError('DENIED', 'Credential is revoked or inactive', { capability, reason: code });
    case 'secret_not_found':
      return new ServiceAuthorityError('DENIED', 'Credential reference is unknown', { capability, reason: code });
    default:
      return new ServiceAuthorityError('AUTHORITY_UNAVAILABLE', 'Credential custody is unavailable', { capability, reason: code ?? 'unknown' });
  }
}
