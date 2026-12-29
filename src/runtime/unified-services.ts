import type { FeltDBOptions, StateFirstDB } from '@feltdb/core';
import { createFeltDbRuntime, FeltDbApiKeyStore, FeltDbAuditSink } from '../storage/api-keys.js';
import { ApiKeyService } from '../api-keys/service.js';
import { WebhookService } from '../webhooks/service.js';
import { FeltDbWebhookEndpointStore, FeltDbWebhookDeliveryStore, FeltDbWebhookAuditSink, FeltDbWebhookIntegrationStore, FeltDbInboundWebhookReplayStore } from '../storage/webhooks.js';
import type { ServiceAuthorizer } from '../authority/authorizer.js';
import type { ServiceExecutionContext, ServiceResource } from '../authority/context.js';
import type { WebhookDestinationPolicy } from '../authority/destination.js';
import { FeltDbEffectEvidenceStore, createEvidenceReader, type EffectEvidenceReader } from '../authority/evidence.js';
import { ServiceGateway, type ServicePrincipalOptions } from '../authority/gateway.js';
import { ConnectorService, type ConnectorDefinition } from '../connectors/service.js';
import { IntegrationService } from '../integrations/service.js';
import type { IntegrationsOptions } from '../integrations/models.js';
import { readCredentialBindings, type CredentialBindingsOptions, type CredentialBindingsResult } from '../configuration/bindings.js';
import { FeltDbObjectStore, type FileObjectStore } from '../files/objects.js';
import { FeltDbFileUploadStore, FeltDbFileUsageStore } from '../files/uploads.js';
import type { FileQuotaPolicy } from '../files/service.js';
import type { StoragePlacementConfig, StoragePlacementResolver } from '../files/placement.js';
import { createObjectStore, type ObjectStoreConfig } from '../files/stores.js';
import type { IntelligenceProviderAdapter } from '../intelligence/providers.js';
import { FeltDbIntelligenceUsageStore, type IntelligencePrice } from '../intelligence/usage.js';
import { SERVICE_CAPABILITY_MANIFEST, type ServiceCapability } from '../authority/manifest.js';
import { defineServicesExtensions, extensionCapabilities, registerServicesExtension, type RegisteredServicesExtension, type ServicesExtension } from '../extensions/extension.js';
import { requireVerifiedPrincipal, type PrincipalClaims, type VerifiedPrincipal } from '../authority/principal.js';
import { ServiceAuthorityError } from '../authority/errors.js';
import { isSecretCustody, type ScopedSecretsResolver, type SecretCustody } from '../secrets/protocol.js';
import { FeltDbSecretMetadataStore } from '../storage/secrets.js';
import { invokeService } from './invoke.js';
import { JobService } from '../jobs/service.js';
import { FeltDbJobStore, FeltDbJobScheduleStore, FeltDbJobAuditSink } from '../jobs/store.js';
import { TransactionBuilder } from './transaction.js';
import { TransactionContextImpl } from './transaction-services.js';
import { parseAppPortConfig, type AppPortConfig } from './dsl.js';
import { ConfigurationService } from '../configuration/service.js';
import { FeltDbConfigurationStore } from '../configuration/storage.js';
import { IntelligenceService } from '../intelligence/service.js';
import { NotificationService } from '../notifications/service.js';
import { InAppNotificationChannel, type NotificationChannel } from '../notifications/channels.js';
import { FeltDbNotificationAuditSink, FeltDbNotificationDeliveryStore, FeltDbNotificationStore } from '../storage/notifications.js';
import { FileService } from '../files/service.js';
import { FeltDbFileAuditSink, FeltDbFileStore } from '../storage/files.js';
import { ScheduleService } from '../schedules/service.js';
import { describeCapabilities, type RuntimeCapabilityDescriptor } from './discovery.js';
import { collectHealth, type AppPortServicesHealth, type ServiceHealthOptions } from './health.js';
import type { ConfigurationDeclaration } from '../configuration/models.js';
import { VERSION } from '../version.js';

/**
 * Unified AppPort Services instance.
 * All three services share a single FeltDB runtime.
 * The application uses this object to access API Keys, Webhooks, and Jobs.
 */
export interface AppPortServices {
  readonly apiKeys: ApiKeyService;
  readonly webhooks: WebhookService;
  readonly jobs: JobService;
  readonly configuration: ConfigurationService;
  /** Canonical provider/model/endpoint/credential configuration. Configuration only: chat generation runs in the executor (`streamGeneration`), not here. */
  readonly intelligence: IntelligenceService;
  readonly notifications: NotificationService;
  readonly files: FileService;
  readonly schedules: ScheduleService;
  /** Outbound HTTP through the gateway (`connectors.request`), to the hosts the host's connectors allow. */
  readonly connectors: ConnectorService;
  /**
   * The integration host (`createServices({ integrations })`): installed providers, durable connections,
   * OAuth and API-key connection lifecycle, and provider capability calls. Undefined without `integrations`.
   */
  readonly integrations?: IntegrationService;
  /** The Policy Enforcement Point every service effect passes through. */
  readonly gateway: ServiceGateway;
  /** The registered management extensions, bound to this instance (empty without any). */
  readonly extensions: readonly RegisteredServicesExtension[];
  /** Deterministic capability manifest. */
  readonly capabilities: readonly ServiceCapability[];
  /** Capability discovery derived from the mounted implementation. */
  readonly discovery: readonly RuntimeCapabilityDescriptor[];

  /**
   * The FeltDB instance every service runs on: the one passed as
   * `createServices({ db })` (local, memory, or remote), else the one
   * `createServices()` opened and owns. Read-only; it is the same object for
   * the life of this services instance.
   */
  readonly db: StateFirstDB;
  /** True only for the very instance the services run on (identity, not configuration equality). */
  usesInstance(db: unknown): boolean;
  /** True when `createServices()` opened the instance itself (and `apiKeys.close()` closes it); false for a host-supplied `db`. */
  readonly ownsDb: boolean;

  /** Read side of the effect evidence the gateway records. See docs/AUTHORITY.md#evidence. */
  readonly evidence: EffectEvidenceReader;

  /**
   * Per-service state and the counts needing attention, from bounded queries
   * over durable state. A trusted, in-process host API (like the services'
   * observation methods): it is not authorized per caller and returns counts
   * only, never records. See docs/health.md.
   */
  health(options?: ServiceHealthOptions): Promise<AppPortServicesHealth>;

  /**
   * Credential binding names and their references (`credential-ref:<id>`), for
   * a host that checks them against its own custody. A trusted, in-process
   * host API like `health()`: not authorized per caller, writes no evidence,
   * returns no counts and no material. One bounded query.
   */
  credentialBindings(options?: CredentialBindingsOptions): Promise<CredentialBindingsResult>;

  /** The safe service API: AuthBoundry authorizes, then the effect runs. */
  invoke(capability: string, input: Record<string, unknown>, options: { readonly principal: VerifiedPrincipal }): Promise<unknown>;
  /** Pre-authorize one transactional effect; the context is single-use. */
  authorize(capability: string, principal: VerifiedPrincipal, resource: Omit<ServiceResource, 'tenantId'> & { readonly tenantId?: string }): Promise<ServiceExecutionContext>;
  /** Brand identity claims from a trusted host authentication adapter. */
  identify(claims: PrincipalClaims | null | undefined): VerifiedPrincipal | null;

  /**
   * Execute application and AppPort operations atomically.
   *
   * All operations in the callback are collected and executed in a single
   * FeltDB transaction. Either all succeed together or all roll back.
   *
   * @param callback Receives a context for queuing operations
   * @returns Result of the callback
   */
  transaction<T>(callback: (tx: TransactionContextImpl) => Promise<T>): Promise<T>;

  /**
   * @internal Test-only. @deprecated Use `db` / `usesInstance(db)`.
   */
  readonly ['_getDb']?: unknown;
}

/**
 * Options for creating AppPort Services.
 */
export interface CreateServicesOptions extends FeltDBOptions {
  /**
   * Use this FeltDB instance instead of opening one. Every service's stores, the
   * effect evidence, and `transaction()` then run on the host's instance, so the
   * application and its services share one source of truth. The host keeps
   * ownership: AppPort Services never closes an instance it was given.
   */
  db?: StateFirstDB;
  /**
   * Optional path to appport.toml DSL configuration.
   * If provided, configuration values override defaults.
   */
  config?: string;
  /** Application identity. Defaults to appport.toml application.name, else the namespace, else "default". */
  application?: string;
  /** AuthBoundry client. Without it every service effect fails closed. */
  authorizer?: ServiceAuthorizer;
  /**
   * Run jobs and schedules without an authorizer, as the trusted `system` principal (local tools
   * and single-user development only). Off by default: without an authorizer, jobs and schedules
   * fail closed like every other service effect. Opting in is explicit because it means any code
   * that holds these services can enqueue work for any tenant.
   */
  trustedLocalJobs?: boolean;
  /**
   * Credential custody, supplied by the host. A `ScopedSecretsResolver` only
   * resolves credentials for authorized effects. A `SecretCustody` (a resolver
   * with `store` and `status`, see `isSecretCustody`) also lets
   * `credential.store` hand it a value and `credential.status` / `health()`
   * report whether material exists. AppPort Services keeps no material either
   * way: values are never FeltDB fields.
   */
  credentials?: ScopedSecretsResolver | SecretCustody;
  authorizationTimeoutMs?: number;
  /** Trusted host-only destination policy override (local development, tests). */
  webhookDestinationPolicy?: WebhookDestinationPolicy;
  /** Server-held API-key verifier key (>= 32 bytes) from the host's secret manager. Never persisted. */
  apiKeyVerifierKey?: string | Uint8Array;
  /** Configuration the application declares; `required` ones without a binding are reported by `health()`. */
  configurationDeclarations?: readonly ConfigurationDeclaration[];
  /**
   * Delivery channels the host supplies, beside the durable in-app inbox (for
   * example `new EmailNotificationChannel({ transport: createMailPort(), address })`).
   * A notification names the channels it is delivered on; `in-app` stays the default.
   */
  notificationChannels?: readonly NotificationChannel[];
  /**
   * Management extensions the host trusts (`defineServicesExtension`): their capabilities join the
   * gateway's manifest, and each is bound to this instance's FeltDB, gateway and application. No
   * second Services instance, database or authorizer is created for them.
   */
  extensions?: readonly ServicesExtension[];
  /**
   * The application's service principal (`{ principalId: 'service:<app>' }`). Jobs and schedules
   * enqueued with `runAs: "service"` (capabilities `jobs.create.service`, `schedules.create.service`)
   * run as it, authorized by AuthBoundry as the application, instead of as the principal that
   * enqueued them. Without it, service-run work is refused. Creator-scoped jobs stay the default.
   */
  servicePrincipal?: ServicePrincipalOptions;
  /** Outbound HTTP integrations the host trusts (`services.connectors`, `connectors.request`). */
  connectors?: readonly ConnectorDefinition[];
  /**
   * The host's clock for durable work: when a job is due, its leases, when a failed job is retried, and the time
   * `transaction()` stamps on what it stages. Defaults to the system clock. A host that runs on its own clock (a test
   * harness, a simulation) passes it here so job timing follows the same time as the rest of the application.
   */
  now?: () => Date;
  /**
   * Destination policy for connectors, intelligence providers and object-store calls. Trusted host
   * code only (local development, tests). Defaults to `webhookDestinationPolicy`.
   */
  outboundDestinationPolicy?: WebhookDestinationPolicy;
  /** File bytes, uploads, quotas. */
  files?: {
    /** Where bytes live. Default: `FeltDbObjectStore` on the services' FeltDB instance. `false`: metadata only. */
    readonly objectStore?: FileObjectStore | false;
    /** Further destinations, selected per file by `placement`: adapters, or configurations (`createObjectStore`). */
    readonly objectStores?: readonly (FileObjectStore | ObjectStoreConfig)[];
    /** Where new files go: configuration (precedence: override, category, environment, application, organization, default) or a resolver. */
    readonly placement?: StoragePlacementConfig | StoragePlacementResolver;
    /** The environment these services run in, for placement's `environments` level. */
    readonly environment?: string;
    /** Per-tenant quota (fixed, or looked up per tenant). Enforced before every write. */
    readonly quota?: FileQuotaPolicy;
    /**
     * Destination policy for the object stores only (reading back, deleting, uploading from the host). Default:
     * `outboundDestinationPolicy`. A host whose operator configured a store on a private or loopback address
     * admits it here, without widening integrations, webhooks or intelligence. Trusted host code only.
     */
    readonly destinationPolicy?: WebhookDestinationPolicy;
    readonly presignExpiresSeconds?: number;
    readonly uploadExpiresSeconds?: number;
    readonly partSize?: number;
  };
  /** Speech-to-text and embedding provider adapters, beside the built-in OpenAI-compatible one. */
  intelligenceProviders?: readonly IntelligenceProviderAdapter[];
  /** Prices for intelligence usage metering. */
  intelligencePrices?: readonly IntelligencePrice[];
  /**
   * Integration providers the host installs (`appport.provider/2` packages) and their OAuth clients.
   * Their operations join the gateway (authorized per call, on a connection) and `invoke`.
   */
  integrations?: IntegrationsOptions;
}

/**
 * Create a unified AppPort Services instance.
 *
 * All services share the same underlying FeltDB runtime and database.
 * This ensures atomic composition: invoice creation, webhook delivery intent,
 * and job enqueue can all happen within one durable transaction.
 *
 * @param options FeltDB runtime configuration (mode, namespace, path, etc.) and optional config path
 * @returns AppPortServices with apiKeys, webhooks, and jobs
 */
export function createServices(options: CreateServicesOptions = {}): AppPortServices {
  // Parse DSL configuration if provided
  let dslConfig: AppPortConfig | undefined;
  if (options.config) {
    dslConfig = parseAppPortConfig(options.config);
  }

  // Create one FeltDB runtime shared by all services
  // Extract FeltDB options (exclude config)
  const {
    config: _unused, application, authorizer, credentials, authorizationTimeoutMs, webhookDestinationPolicy, apiKeyVerifierKey, configurationDeclarations, notificationChannels,
    extensions: extensionInput, servicePrincipal, connectors, outboundDestinationPolicy, files: filesOptions, intelligenceProviders, intelligencePrices, trustedLocalJobs: _trustedLocalJobs, integrations: integrationsOptions,
    // Ours, not FeltDB's: `createFeltDB` refuses an option it would ignore.
    now: _now,
    ...feltdbOptions
  } = options;
  const outboundPolicy = outboundDestinationPolicy ?? webhookDestinationPolicy;
  // Validated before anything is opened: a bad declaration never leaves a half-built host.
  const extensions = defineServicesExtensions(extensionInput ?? []);
  const extensionManifest = extensions.flatMap(extensionCapabilities);
  const runtime = createFeltDbRuntime(feltdbOptions);
  const { db } = runtime;
  const evidenceStore = new FeltDbEffectEvidenceStore(db);
  // Built before the gateway: its capabilities (management and every provider operation) join the gateway's.
  const integrationService = integrationsOptions
    ? new IntegrationService({ ...integrationsOptions, db, ...(outboundPolicy ? { destinationPolicy: outboundPolicy } : {}) })
    : undefined;
  const gateway = new ServiceGateway({
    application: application ?? dslConfig?.application.name ?? feltdbOptions.namespace ?? 'default',
    authorizer,
    credentials,
    evidence: evidenceStore,
    authorizationTimeoutMs,
    ...(extensionManifest.length ? { extensionCapabilities: extensionManifest } : {}),
    ...(integrationService ? { integrationCapabilities: integrationService.capabilities } : {}),
    ...(servicePrincipal ? { servicePrincipal } : {}),
  });
  integrationService?.bindGateway(gateway);
  const authority = authorizer || credentials ? gateway : undefined;

  const apiKeyService = new ApiKeyService({
    store: new FeltDbApiKeyStore(db),
    auditSink: new FeltDbAuditSink(db),
    runtime,
    applicationId: gateway.application,
    authority,
    ...(apiKeyVerifierKey ? { verifierKey: apiKeyVerifierKey } : {}),
  });

  const webhookService = new WebhookService({
    endpointStore: new FeltDbWebhookEndpointStore(db),
    deliveryStore: new FeltDbWebhookDeliveryStore(db),
    auditSink: new FeltDbWebhookAuditSink(db),
    integrationStore: new FeltDbWebhookIntegrationStore(db),
    replayStore: new FeltDbInboundWebhookReplayStore(db),
    destinationPolicy: webhookDestinationPolicy,
    authority,
  });
  integrationService?.attachWebhooks(webhookService);

  // Jobs and schedules always go through the gateway (which, without an authorizer, refuses with
  // AUTHORITY_UNAVAILABLE), unless the host explicitly opts into trusted local jobs.
  const jobAuthority = authority ?? (options.trustedLocalJobs ? undefined : gateway);
  const jobService = new JobService({
    jobStore: new FeltDbJobStore(db),
    scheduleStore: new FeltDbJobScheduleStore(db),
    auditSink: new FeltDbJobAuditSink(db),
    ...(jobAuthority ? { authority: jobAuthority } : {}),
    ...(options.now ? { now: options.now } : {}),
  });
  const scheduleService = new ScheduleService({ jobs: jobService, ...(jobAuthority ? { authority: jobAuthority } : {}) });
  integrationService?.attachJobs(jobService);
  const configurationStore = new FeltDbConfigurationStore(db);
  const configurationService = new ConfigurationService({
    store: configurationStore,
    ...(configurationDeclarations ? { declarations: configurationDeclarations } : {}),
    transfer: { webhooks: webhookService, schedules: scheduleService },
    secretMetadata: new FeltDbSecretMetadataStore(db),
    ...(authority ? { authority } : {}),
  });
  const objectStore = filesOptions?.objectStore === false ? undefined : filesOptions?.objectStore ?? new FeltDbObjectStore(db);
  const notificationService = new NotificationService({
    store: new FeltDbNotificationStore(db),
    deliveryStore: new FeltDbNotificationDeliveryStore(db),
    auditSink: new FeltDbNotificationAuditSink(db),
    jobs: jobService,
    authority: gateway,
    ...(notificationChannels?.length ? { channels: [new InAppNotificationChannel(), ...notificationChannels] } : {}),
  });
  const fileService = new FileService({
    store: new FeltDbFileStore(db),
    auditSink: new FeltDbFileAuditSink(db),
    ...(authority ? { authority } : {}),
    ...(objectStore || filesOptions?.objectStores?.length ? { uploads: new FeltDbFileUploadStore(db) } : {}),
    ...(objectStore ? { objectStore } : {}),
    ...(filesOptions?.objectStores?.length ? { objectStores: filesOptions.objectStores.map((store) => ('provider' in store && !('put' in store) ? createObjectStore(store) : store as FileObjectStore)) } : {}),
    ...(filesOptions?.placement ? { placement: filesOptions.placement } : {}),
    ...(filesOptions?.environment ? { environment: filesOptions.environment } : {}),
    usage: new FeltDbFileUsageStore(db),
    ...(filesOptions?.quota ? { quota: filesOptions.quota } : {}),
    ...(filesOptions?.destinationPolicy ?? outboundPolicy ? { destinationPolicy: filesOptions?.destinationPolicy ?? outboundPolicy } : {}),
    ...(filesOptions?.presignExpiresSeconds ? { presignExpiresSeconds: filesOptions.presignExpiresSeconds } : {}),
    ...(filesOptions?.uploadExpiresSeconds ? { uploadExpiresSeconds: filesOptions.uploadExpiresSeconds } : {}),
    ...(filesOptions?.partSize ? { partSize: filesOptions.partSize } : {}),
  });
  const intelligenceService = new IntelligenceService({
    store: configurationStore,
    ...(authority ? { authority } : {}),
    usage: new FeltDbIntelligenceUsageStore(db),
    ...(intelligenceProviders?.length ? { providers: intelligenceProviders } : {}),
    ...(intelligencePrices?.length ? { prices: intelligencePrices } : {}),
    ...(outboundPolicy ? { destinationPolicy: outboundPolicy } : {}),
    ...(objectStore ? { files: async (tenantId, fileId, caller) => {
      const { file, bytes } = await fileService.download(tenantId, fileId, caller);
      return { bytes, name: file.name, ...(file.contentType ? { contentType: file.contentType } : {}) };
    } } : {}),
  });
  const connectorService = new ConnectorService({
    ...(connectors?.length ? { connectors } : {}),
    ...(authority ? { authority } : {}),
    ...(outboundPolicy ? { destinationPolicy: outboundPolicy } : {}),
  });
  const invokable = {
    gateway,
    apiKeys: apiKeyService,
    webhooks: webhookService,
    jobs: jobService,
    configuration: configurationService,
    intelligence: intelligenceService,
    notifications: notificationService,
    files: fileService,
    schedules: scheduleService,
    connectors: connectorService,
  };

  const services: AppPortServices = {
    ...invokable,
    ...(integrationService ? { integrations: integrationService } : {}),
    // Unchanged without extensions; with them, the extensions' capabilities follow the built-in manifest.
    capabilities: extensionManifest.length ? Object.freeze([...SERVICE_CAPABILITY_MANIFEST, ...extensionManifest]) : SERVICE_CAPABILITY_MANIFEST,
    extensions: Object.freeze(extensions.map((extension) => registerServicesExtension(extension, { db, gateway, application: gateway.application }))),
    discovery: describeCapabilities({
      apikeys: true,
      webhooks: true,
      jobs: true,
      schedules: true,
      notifications: true,
      files: true,
      configuration: true,
      credentials: true,
      intelligence: true,
      connectors: true,
      secrets: false,
      'runtime-events': false,
    }),
    db,
    ownsDb: runtime.owned,
    usesInstance: (candidate) => candidate === db,
    evidence: createEvidenceReader(evidenceStore, gateway.application),
    health: (healthOptions) => collectHealth({
      db,
      application: gateway.application,
      version: VERSION,
      authorizer: Boolean(authorizer),
      credentials: Boolean(credentials),
      ...(isSecretCustody(credentials) ? { custody: credentials } : {}),
      declarations: configurationService.declarations,
    }, healthOptions),
    credentialBindings: (bindingOptions) => readCredentialBindings(db, gateway.application, bindingOptions),
    invoke: (capability, input, invokeOptions) => {
      // Integration capabilities are contributed at runtime (not in the static manifest): routed to the integration host.
      if (integrationService?.handles(capability)) {
        if (input !== undefined && (input === null || typeof input !== 'object' || Array.isArray(input))) {
          return Promise.reject(new ServiceAuthorityError('INVALID_REQUEST', 'Service input must be an object'));
        }
        return integrationService.invoke(capability, (input ?? {}) as Record<string, unknown>, requireVerifiedPrincipal(invokeOptions?.principal));
      }
      return invokeService(invokable, capability, input, invokeOptions);
    },
    authorize: (capability, principal, resource) => {
      const verified = requireVerifiedPrincipal(principal);
      return gateway.authorize(capability, verified, { ...resource, tenantId: resource.tenantId ?? verified.tenantId });
    },
    identify: (claims) => gateway.identify(claims),

    /**
     * Execute application and AppPort operations in a single atomic transaction.
     */
    async transaction<T>(callback: (tx: TransactionContextImpl) => Promise<T>): Promise<T> {
      const builder = new TransactionBuilder();
      const context = new TransactionContextImpl(builder, gateway, (tenantId) => webhookService.listWebhookEndpoints(tenantId), options.now);

      // Execute callback to collect operations, then wait for queued validations
      const result = await callback(context);
      await context._settle();

      // Commit all operations in a single FeltDB transaction
      await builder.commit(db);

      return result;
    },

    /**
     * @internal Test-only access to database
     */
    ['_getDb']: db,
  };
  // The instance in use never changes: assigning `db` or `ownsDb` throws in strict mode.
  Object.defineProperty(services, 'db', { value: db, writable: false, configurable: false, enumerable: true });
  Object.defineProperty(services, 'ownsDb', { value: runtime.owned, writable: false, configurable: false, enumerable: true });
  return services;
}
