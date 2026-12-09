export { CONNECTION_STATES, isUsable, nextState, transitionTable, type ConnectionEvent, type ConnectionState } from './lifecycle.js';
export {
  connectionView,
  type ConnectResult,
  type IntegrationConnection,
  type IntegrationConnectionView,
  type IntegrationOwner,
  type IntegrationProviderRegistration,
  type IntegrationsOptions,
  type SyncOptions,
  type OAuthClientConfiguration,
  type PendingAuthorization,
} from './models.js';
export { capabilityScopes, describeProvider, INTEGRATION_MANAGEMENT_CAPABILITIES, type ProviderDescriptor } from './registry.js';
export { INTEGRATION_COLLECTIONS, type IntegrationCallRecord } from './store.js';
export { IntegrationError, IntegrationService, type CallbackInput, type ConnectInput, type ProviderInvokeInput } from './service.js';
export { INTEGRATION_SYNC_CAPABILITIES } from './registry.js';
export {
  CALENDAR_EVENT_SCHEMA_ID,
  type AttendeeResponse,
  type CalendarEvent,
  type CalendarEventDraft,
  type CalendarSyncAdapter,
  type CalendarTime,
  type ChangesPage,
  type ChangesRequest,
  type NotificationSignal,
  type ProviderCallSpec,
  type SubscribeRequest,
  type SubscriptionHandle,
} from './sync-contract.js';
export { INTEGRATION_EVENTS_COLLECTION, INTEGRATION_SUBSCRIPTIONS_COLLECTION, type IntegrationSubscription, type RecordedCalendarEvent, type SubscriptionState, type SubscriptionView } from './sync-store.js';
export { MAINTAIN_JOB, SYNC_JOB, type CalendarEventListener, type CreateSubscriptionInput, type SyncRunResult } from './sync.js';
