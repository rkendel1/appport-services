export { CONNECTION_STATES, isUsable, nextState, transitionTable, type ConnectionEvent, type ConnectionState } from './lifecycle.js';
export {
  connectionView,
  type ConnectResult,
  type IntegrationConnection,
  type IntegrationConnectionView,
  type IntegrationOwner,
  type IntegrationProviderRegistration,
  type IntegrationsOptions,
  type OAuthClientConfiguration,
  type PendingAuthorization,
} from './models.js';
export { capabilityScopes, describeProvider, INTEGRATION_MANAGEMENT_CAPABILITIES, type ProviderDescriptor } from './registry.js';
export { INTEGRATION_COLLECTIONS, type IntegrationCallRecord } from './store.js';
export { IntegrationError, IntegrationService, type CallbackInput, type ConnectInput, type ProviderInvokeInput } from './service.js';
