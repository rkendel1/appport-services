// ============================================================================
// CONSUMER-FACING PUBLIC API
// ============================================================================

// The installed package version, read from its own package.json (also exported as `@appport/services/package.json`).
export { VERSION } from './version.js';

// Primary factory for creating unified AppPort Services
export { appport, capabilityRegistry, createCapabilityPlan, CapabilityNotDeclaredError } from './runtime/appport.js';
export type { AppPortApplication, AppPortJobHandler, CapabilityFactoryContext, AppPortApiCapability, AppPortApiKeys, AppPortCapabilityName, AppPortJobs, AppPortNotifications, AppPortOptions, AppPortRouteContext, AppPortRouteHandler, AppPortState, AppPortStateCollection, AppPortTenantServices, AppPortWebhooks, CapabilityPlan } from './runtime/appport.js';
export { createServices } from './runtime/unified-services.js';
export type { AppPortServices, CreateServicesOptions } from './runtime/unified-services.js';
export { CAPABILITY_CATALOG, describeCapabilities } from './runtime/discovery.js';
export type { CapabilityCatalogId, RuntimeCapabilityDescriptor } from './runtime/discovery.js';
export { DEFAULT_HEALTH_COUNT_LIMIT, MAX_HEALTH_COUNT_LIMIT } from './runtime/health.js';
export type {
  AppPortServicesHealth, ServiceHealthState, ServiceHealthOptions, HealthAttention, AuthorityHealth,
  ApiKeysHealth, WebhooksHealth, JobsHealth, SchedulesHealth, NotificationsHealth, FilesHealth, ConfigurationHealth, IntelligenceHealth, CredentialBindingHealth,
} from './runtime/health.js';

// Authority boundary: AppPort Services is a Policy Enforcement Point, not an authority.
export {
  SERVICE_CAPABILITY_MANIFEST, LEGACY_SCOPE_MIGRATION, getServiceCapability, serviceCapabilityManifestDigest,
  ServiceAuthorityError, ServiceMigrationError, isServiceAuthorityError,
  ServiceGateway, FeltDbEffectEvidenceStore, assertEvidenceHasNoSecrets, evidenceState,
  DEFAULT_EVIDENCE_LOOKUP_LIMIT, MAX_EVIDENCE_LOOKUP_LIMIT,
  isVerifiedPrincipal, requireVerifiedPrincipal, isExecutionContext, assertExecutionContext,
  isCredentialRef, formatCredentialRef, validateDestination, isForbiddenAddress,
} from './authority/index.js';
export type {
  ServiceCapability, ServiceCapabilityName, ServiceEffect, ServiceFailureCode,
  ServiceAuthorizer, ServiceAuthorizationRequest, ServiceAuthorizationDecision, AuthorizationSubject, AuthorizationResource,
  VerifiedPrincipal, PrincipalClaims, PrincipalVerification, ServiceExecutionContext, ServiceResource, AuthorizationEvidence,
  CredentialRef, EffectEvidence, EffectEvidenceStore, EffectOutcome, ServiceGatewayOptions,
  EffectEvidenceState, EffectEvidenceRecord, EffectEvidenceLookup, EffectEvidenceLookupOptions, EffectEvidenceReader, ExecuteOptions, EffectTools, CredentialCustodyOptions,
  WebhookDestinationPolicy, ValidatedDestination, ResolvedAddress,
} from './authority/index.js';
export { invokeService } from './runtime/invoke.js';
export type { InvokableServices, InvokeOptions } from './runtime/invoke.js';
export type { JobExecution } from './jobs/service.js';
export type { InboundWebhookHandler, InboundWebhookHandlerInput } from './webhooks/service.js';
export type { InboundWebhookVerifier, InboundWebhookRefusal, InboundWebhookRefusalReason, VerifiedInboundWebhookEvent } from './webhooks/models.js';
export { ApiKeyScopesNotSupportedError } from './api-keys/service.js';

// Agent Feedback Protocol: durable FeedbackStore for @appport/sdk createFeedbackProvider (>= 1.7.0)
export { FeltDbFeedbackStore, FeedbackStoreIntegrityError, FeedbackStoreRejectedError, feedbackStoreContract } from './storage/feedback.js';
export type { FeltDbFeedbackStoreOptions, FeedbackStoreContract, FeedbackStoreRecord, FeedbackSummary } from './storage/feedback.js';

// Atomic transaction API
export type { AppPortTransactionContext, AppPortTransactionCollection } from './runtime/transaction.js';

// AppPort Services DSL (appport.toml configuration)
export { parseAppPortConfig, parseAppPortConfigText, AppPortConfigError } from './runtime/dsl.js';
export type { AppPortConfig, AppPortContractSnapshot, DeploymentMode } from './runtime/dsl.js';
export { AppPortEvents, AppPortTenantContext } from './runtime/platform.js';
export type { AppPortEvent, AppPortHttpRuntime, EventSubscription } from './runtime/platform.js';
export {
  API_KEY_MANAGEMENT_CAPABILITIES,
  createManagementRouter, managementErrorHandler,
  ManagementAuthenticationError, ManagementAuthorizationError,
} from './runtime/management.js';
export { APPPORT_UI_CONTRIBUTIONS, UI_DISCOVERY_PATH, UI_PROTOCOL_ID, createUiContribution, createUiDiscoveryDocument, createUiPages, type UiPage } from './runtime/ui.js';
export type { UiMountedServices } from './runtime/ui.js';
export type {
  ApiKeyManagementCapability, CreateManagementRouterOptions, ManagementAuthenticationAdapter,
  ManagementAuthorizationAdapter, ManagementAuthorizationContext, ManagementAuthorizationResult, ManagementServices,
} from './runtime/management.js';

// Standalone management host (`appport-services serve`)
export {
  createManagementHostAuthenticate, startManagementHost,
  DEFAULT_MANAGEMENT_HOST, DEFAULT_MANAGEMENT_PORT,
} from './runtime/management-host.js';
export type { ManagementHostOptions, ManagementHostRuntime } from './runtime/management-host.js';
export { resolveDeployment, createConfiguredRuntime, DEFAULT_APPLICATION, DEFAULT_STATE_DIRECTORY } from './runtime/deployment.js';
export type { ResolvedDeployment } from './runtime/deployment.js';

// Intelligence (provider/model/endpoint/credential configuration)
export { IntelligenceService, IntelligenceValidationError, INTELLIGENCE_CATALOG, CUSTOM_PROVIDER_ID, getIntelligenceProvider } from './intelligence/index.js';
export {
  streamGeneration, supportsGeneration, generationDigest, toolName, capabilityName, sseEvents, scrubSecret, IntelligenceGenerationError,
  DEFAULT_GENERATION_TIMEOUT_MS, DEFAULT_MAX_TOKENS,
  type GenerationConnection, type GenerationMessage, type GenerationRequest, type GenerationResult, type GenerationRole, type GenerationProblem,
  type ToolCall, type ToolDefinition, type FinishReason,
} from './intelligence/index.js';
export type {
  IntelligenceProvider, IntelligenceModel, IntelligenceEndpoint, IntelligenceProtocol, CredentialRequirement,
  IntelligenceConfigurationView, IntelligenceRuntimeConfiguration, IntelligenceSelection, IntelligenceWriteInput, IntelligenceCredentialInput,
} from './intelligence/index.js';

// Service classes (consumers construct services via createServices)
export { ApiKeyService } from './api-keys/service.js';
export { WebhookService } from './webhooks/service.js';
export { DEFAULT_WEBHOOK_DELIVERY_PAGE, MAX_WEBHOOK_DELIVERY_PAGE, WEBHOOK_DELIVERY_STATUSES } from './webhooks/models.js';
export { JobService, JobWorker } from './jobs/index.js';
export { NotificationService, NotificationAuthorizationError, NotificationValidationError, NotificationNotFoundError, NotificationSensitiveDataError, NOTIFICATION_DELIVERY_JOB } from './notifications/index.js';
export { NOTIFICATION_UNREAD_EXAMINATION_LIMIT, NOTIFICATION_MARK_ALL_READ_LIMIT } from './notifications/index.js';
export { NotificationChannelRegistry, InAppNotificationChannel, BrowserNotificationChannel, BROWSER_NOTIFICATION_EVENT, assertNoCredentials } from './notifications/index.js';
export { EmailNotificationChannel, type EmailTransport, type EmailMessage, type EmailContent, type EmailChannelOptions } from './notifications/index.js';
export { createNotificationRouter, notificationErrorHandler } from './notifications/index.js';
export { FeltDbNotificationStore, FeltDbNotificationDeliveryStore, FeltDbNotificationAuditSink } from './storage/notifications.js';
export {
  NotificationStoreCursorError, NOTIFICATIONS_BY_RECIPIENT_INDEX, NOTIFICATIONS_BY_RECIPIENT_TYPE_INDEX, NOTIFICATION_PAGE_EXAMINATION_LIMIT,
  type NotificationStore, type NotificationRecipientQuery, type NotificationRecipientPage,
} from './storage/notifications.js';
export { FileService, FileAuthorizationError, FileValidationError, FileNotFoundError } from './files/index.js';
export { FeltDbFileStore, FeltDbFileAuditSink } from './files/index.js';
export { ScheduleService, ScheduleAuthorizationError, ScheduleValidationError } from './schedules/index.js';
export {
  ConfigurationService, ConfigurationAuthorizationError, ConfigurationValidationError,
  CONFIGURATION_EXPORT_FORMAT, CONFIGURATION_EXPORT_FORMAT_VERSION, parseExportDocument as parseConfigurationExport,
  createConfigurationRouter, createConfigurationManagementRouter, createConfigurationUiRouter, configurationErrorHandler,
  MAX_CREDENTIAL_VALUE_LENGTH,
} from './configuration/index.js';
export type {
  ConfigurationEnvironment, ConfigurationKind, ConfigurationScope, ConfigurationVariableView,
  ConfigurationSecretView, ConfigurationDeclaration, ConfigurationList, ConfigurationAuditEvent,
  ConfigurationExportDocument, ConfigurationExportVariable, ConfigurationExportSecret, ConfigurationExportWebhookEndpoint, ConfigurationExportSchedule,
  ConfigurationExportOptions, ConfigurationImportOptions, ConfigurationImportReport, ConfigurationImportItem, ConfigurationImportAction,
  ConfigurationImportKind, ConfigurationMissingSecret,
  CredentialStoreInput, CredentialStoreResult, CredentialStatusInput, CredentialStatusView,
} from './configuration/index.js';
export type { Secret, SecretVersion, SecretMetadata, SecretStatus, SecretVersionStatus, SecretAuditEvent, RegisterSecretInput, RotateSecretInput, SecretOperationInput, ResolveSecretInput, SecretReference, SecretResolutionContext, ScopedResolveSecretInput, ResolvedSecret, SecretResolutionFailureCode, SecretsProtocol, ScopedSecretsResolver, SecretCustody, SecretAccessContext, SecretCustodyWriteResult, SecretCustodyStatus } from './secrets/index.js';
export { isSecretCustody } from './secrets/index.js';
export { FeltDbSecretMetadataStore } from './storage/secrets.js';
export type { SecretMetadataStore, SecretStoredRecord, SecretFailureRecord } from './storage/secrets.js';
export {
  SecretError, SecretNotFoundError, SecretRevokedError, SecretExpiredError, SecretResolutionDeniedError,
  SecretProviderUnavailableError, InvalidSecretReferenceError, InvalidSecretLifecycleOperationError,
  SecretTenantMismatchError, SecretInactiveError, SecretProviderMismatchError, SecretUnavailableError, SecretInternalError,
} from './secrets/index.js';

// Domain types
export type {
  ApiKey,
  ApiKeyAuditEvent,
  ApiKeyAuditQuery,
  ApiKeyAuditType,
  ApiKeyListOptions,
  ApiKeyResourceRule,
  ApiKeyRestrictions,
  ApiKeyStatus,
  ApiKeyView,
  CreateApiKeyInput,
  CreatedApiKey,
  RevokeAllApiKeysInput,
  RevokeAllApiKeysResult,
  RevokeApiKeyInput,
  RotateApiKeyInput,
  RotatedApiKey,
  UpdateApiKeyInput,
} from './api-keys/models.js';
export type {
  WebhookEndpoint,
  WebhookEndpointView,
  CreateWebhookEndpointInput,
  DisableWebhookEndpointInput,
  WebhookDelivery,
  WebhookDeliveryView,
  WebhookDeliveryStatus,
  WebhookDeliveryQuery,
  WebhookEvent,
  EmitWebhookEventInput,
  WebhookAuditEvent,
  WebhookDeliveryResult,
  WebhookIntegration,
  RegisterWebhookIntegrationInput,
  InboundWebhookRequest,
  InboundWebhookEvent,
  InboundWebhookResult,
  DurablePrincipal,
} from './webhooks/models.js';
export type {
  Job,
  JobStatus,
  JobSchedule,
  JobAuditEvent,
  CreateJobInput,
  ScheduleRecurringInput,
} from './jobs/index.js';
export type { AuthenticatedPrincipal } from './contract/principals.js';
export type {
  Notification, NotificationDelivery, NotificationAuditEvent, NotificationAuditType, NotificationPriority, NotificationSource, NotificationStatus,
  NotificationDeliveryStatus, CreateNotificationInput, NotificationListOptions, NotificationPage, NotificationResult, NotificationServiceOptions,
  NotificationInboxOptions, NotificationUnreadCountOptions, NotificationUnreadCount, NotificationMarkAllReadOptions, NotificationMarkAllReadResult,
  NotificationChannel, NotificationDeliveryResult, BrowserNotificationMessage, BrowserNotificationTransport,
} from './notifications/index.js';
export type { File, FileAuditEvent, CreateFileInput, UpdateFileInput, FileReferences, FileReferenceOptions } from './files/index.js';
export type { Schedule, CreateScheduleInput } from './schedules/index.js';

// 0.21.0: service principal jobs, file bytes and object storage, intelligence execution and metering,
// outbound connectors, contact notifications, credential removal and binding references.
export type { JobRunAs } from './jobs/index.js';
export { JobTerminalError } from './jobs/index.js';
export type { ServicePrincipalOptions } from './authority/gateway.js';
export { SERVICE_PRINCIPAL_TYPE } from './authority/principal.js';
export { sendOutboundRequest, DEFAULT_OUTBOUND_TIMEOUT_MS, DEFAULT_OUTBOUND_MAX_RESPONSE_BYTES } from './authority/outbound.js';
export type { OutboundHttpRequest, OutboundHttpResponse } from './authority/outbound.js';
export {
  FileQuotaExceededError, MAX_INLINE_UPLOAD_BYTES, MAX_UPLOAD_PARTS, MAX_VERIFIED_DIRECT_UPLOAD_BYTES,
  ConfiguredPlacementResolver, PlacementError, STORAGE_PLACEMENT_PRECEDENCE, createObjectStore, OBJECT_STORE_PROVIDERS,
  FeltDbObjectStore, DEFAULT_FELTDB_CHUNK_BYTES, S3ObjectStore, FeltDbFileUploadStore, FeltDbFileUsageStore,
  signAwsRequest, presignAwsUrl, verifyAwsSignature, sha256Hex,
} from './files/index.js';
export type {
  FileServiceOptions, FileQuotaPolicy, FileBytesInput, UploadFileInput, CreateUploadUrlInput, BeginUploadInput, FileUploadView, FileUsageView, FileSweepResult,
  FileObjectStore, ObjectStoreContext, PresignedRequest, PresignPutOptions, ObjectMetadata, ObjectPart, S3ObjectStoreOptions,
  ObjectStoreConfig, StoragePlacement, StoragePlacementConfig, StoragePlacementRequest, StoragePlacementResolver, StoragePlacementRule,
  FileUpload, FileUploadStatus, FileUploadStore, FileUsage, FileUsageStore, FileQuota,
  SigV4Credentials, SigV4Scope, SigV4Signature, SignRequestInput, PresignInput,
} from './files/index.js';
export {
  OpenAICompatibleProvider, INTELLIGENCE_MODALITIES, INTELLIGENCE_CONFIGURATION_NAMES, INTELLIGENCE_SELECTION_NAME, INTELLIGENCE_CREDENTIAL_NAME,
  MAX_TRANSCRIPTION_BYTES, MAX_EMBEDDING_INPUTS, MAX_EMBEDDING_INPUT_LENGTH, FeltDbIntelligenceUsageStore, INTELLIGENCE_USAGE_EXAMINATION_LIMIT,
} from './intelligence/index.js';
export type {
  IntelligenceModality, IntelligenceProviderAdapter, IntelligenceProviderIO, TranscriptionRequest, TranscriptionResult, TranscriptionSegment,
  EmbeddingRequest, EmbeddingResult, TranscribeInput, TranscribeResult, EmbedInput, EmbedResult, IntelligenceCallUsage, IntelligenceUsageQuery,
  IntelligenceUsageRecord, IntelligenceUsageStore, IntelligenceUsageSummary, IntelligenceUsageTotal, IntelligenceUsageUnit, IntelligencePrice,
  IntelligenceServiceOptions, IntelligenceFileReader,
} from './intelligence/index.js';
export { ConnectorService } from './connectors/index.js';
export type { ConnectorAuth, ConnectorDefinition, ConnectorView, ConnectorRequestInput, ConnectorResponse, ConnectorServiceOptions } from './connectors/index.js';
export { PushNotificationChannel, RecordingEmailTransport, RecordingPushTransport, CONTACT_RECIPIENT_PREFIX, contactRecipient, normalizeContact } from './notifications/index.js';
export type { PushTransport, PushMessage, PushChannelOptions, NotificationContact } from './notifications/index.js';
export { readCredentialBindings, DEFAULT_CREDENTIAL_BINDINGS_LIMIT, MAX_CREDENTIAL_BINDINGS_LIMIT } from './configuration/bindings.js';
export type { CredentialBindingReference, CredentialBindingsOptions, CredentialBindingsResult } from './configuration/bindings.js';
export type { CredentialRemoveInput, CredentialRemoveResult } from './configuration/service.js';
export type { SecretRemovedRecord } from './storage/secrets.js';
// HTTP integration
export { authenticateBearerToken } from './runtime/api-keys.js';
export {
  createApiKeyAuth,
  assertTenant,
  AuthenticationError,
  TenantMismatchError,
  RequestContext,
  type HttpRequest,
  type AuthenticationResult,
} from './runtime/http-adapter.js';
export { apiKeyAuth, requireApiKeyAuth } from './runtime/express-middleware.js';

// ============================================================================
// NOTE: Internal exports (FeltDB stores, runtime, legacy APIs) are kept in
// src/_internal.ts to enforce the public/private boundary. The compiled
// dist/src/index.js contains ONLY the consumer-facing public API above.
// ============================================================================

// What the services store, as FeltDB application-contract entries (docs/contract.md).
export {
  servicesContract,
  SERVICE_COLLECTIONS,
  SERVICE_INDEXES,
  SERVICE_LOOKUP_INDEXES,
  SERVICE_NAMES,
  SERVICE_REQUIREMENTS,
  SERVICES_CONTRACT_VERSION,
} from './contract/services-contract.js';
export type {
  ServiceName,
  ServicesContractCollection,
  ServicesContractField,
  ServicesContractFragment,
  ServicesContractIndex,
} from './contract/services-contract.js';

// Management extensions: another package's pages, routes and capabilities in this host.
export { defineServicesExtension, defineServicesExtensions, ServicesExtensionError } from './extensions/extension.js';
export type { ServicesExtension, ServicesExtensionCapability, ServicesExtensionPage, ServicesExtensionContext, RegisteredServicesExtension } from './extensions/extension.js';

// Integration host: installed appport.provider/2 providers, durable connections, OAuth/API-key lifecycle.
export {
  CONNECTION_STATES, INTEGRATION_COLLECTIONS, INTEGRATION_MANAGEMENT_CAPABILITIES, IntegrationError, IntegrationService,
  capabilityScopes, connectionView, describeProvider, isUsable, nextState, transitionTable,
  CALENDAR_EVENT_SCHEMA_ID, INTEGRATION_EVENTS_COLLECTION, INTEGRATION_SUBSCRIPTIONS_COLLECTION, INTEGRATION_SYNC_CAPABILITIES, MAINTAIN_JOB, SYNC_JOB,
  INTEGRATION_EVENT_CAPABILITIES, INTEGRATION_INBOUND_EVENTS_COLLECTION, providerFiles,
} from './integrations/index.js';
export type {
  CallbackInput, ConnectInput, ConnectResult, ConnectionEvent, ConnectionState, IntegrationCallRecord, IntegrationConnection,
  IntegrationConnectionView, IntegrationOwner, IntegrationProviderRegistration, IntegrationsOptions, OAuthClientConfiguration,
  PendingAuthorization, ProviderDescriptor, ProviderInvokeInput,
  AttendeeResponse, CalendarEvent, CalendarEventDraft, CalendarEventListener, CalendarSyncAdapter, CalendarTime, ChangesPage, ChangesRequest,
  CreateSubscriptionInput, IntegrationSubscription, NotificationSignal, ProviderCallSpec, RecordedCalendarEvent, SubscribeRequest,
  SubscriptionHandle, SubscriptionState, SubscriptionView, SyncOptions, SyncRunResult,
  ConnectionAccount, OAuthHttpRequest, OAuthHttpResponse, OAuthProtocolProfile, OAuthTokens, TokenEndpointResult,
  InboundEventListener, InboundEventState, InboundIntakeResult, InboundResponse, InteractionHandler, ProviderEventAdapter,
  ProviderEventClassification, ProviderEventEnvelope, RecordedInboundEvent, ProviderFile, ProviderFileInput, ProviderFiles, ProviderFilesOptions,
} from './integrations/index.js';
