import { Router, json as jsonBody, type NextFunction, type Request, type Response } from 'express';
import rateLimit from 'express-rate-limit';

import type { ApiKeyService } from '../api-keys/service.js';
import type { AuthenticatedPrincipal } from '../contract/principals.js';
import { createConfigurationRouter, isBodyParseError } from '../configuration/http.js';
import { createIntelligenceRouter } from '../intelligence/http.js';
import type { IntelligenceService } from '../intelligence/service.js';
import { createConfigurationUiRouter, normalizeBasePath } from '../configuration/ui.js';
import { UI_DISCOVERY_PATH, createUiContribution, createUiDiscoveryDocument, createUiPages } from './ui.js';
import { ConfigurationAuthorizationError, ConfigurationService, ConfigurationValidationError } from '../configuration/service.js';
import { FileAuthorizationError, type FileService } from '../files/service.js';
import type { JobService } from '../jobs/service.js';
import { notificationListOptions } from '../notifications/http.js';
import { NotificationAuthorizationError, type NotificationService } from '../notifications/service.js';
import { ScheduleAuthorizationError, type ScheduleService } from '../schedules/service.js';
import type { WebhookService } from '../webhooks/service.js';
import { ServiceAuthorityError, ServiceMigrationError, isServiceAuthorityError } from '../authority/errors.js';
import type { ServiceGateway } from '../authority/gateway.js';
import { isVerifiedPrincipal, type PrincipalClaims, type VerifiedPrincipal } from '../authority/principal.js';
import { ownedBy } from './invoke.js';
import { isRegisteredServicesExtension, type RegisteredServicesExtension } from '../extensions/extension.js';

export const API_KEY_MANAGEMENT_CAPABILITIES = {
  read: 'apikeys.read',
  create: 'apikeys.create',
  revoke: 'apikeys.revoke',
} as const;

export type ApiKeyManagementCapability = typeof API_KEY_MANAGEMENT_CAPABILITIES[keyof typeof API_KEY_MANAGEMENT_CAPABILITIES];

/** @deprecated Management authorization is performed by AuthBoundry through the service gateway. */
export interface ManagementAuthorizationContext {
  readonly principal: AuthenticatedPrincipal;
  readonly tenantId: string;
  readonly request: Request;
}

/**
 * Trusted host authentication adapter. It returns the identity the host
 * verified (a session, SSO token, or an API-key principal). It never returns
 * permissions; any scopes on the claims are ignored.
 */
export type ManagementAuthenticationAdapter = (request: Request) => PrincipalClaims | VerifiedPrincipal | null | Promise<PrincipalClaims | VerifiedPrincipal | null>;
/** @deprecated */
export type ManagementAuthorizationResult = boolean | { readonly allowed: boolean };
/** @deprecated Rejected: a second authorization layer beside AuthBoundry is not permitted. */
export type ManagementAuthorizationAdapter = (
  capability: ApiKeyManagementCapability,
  context: ManagementAuthorizationContext,
) => ManagementAuthorizationResult | Promise<ManagementAuthorizationResult>;

export interface ManagementServices {
  /** Update, rotation, and audit routes are mounted only when the service provides them. */
  readonly apiKeys?: Pick<ApiKeyService, 'createApiKey' | 'listApiKeys' | 'revokeApiKey'> & Partial<Pick<ApiKeyService, 'updateApiKey' | 'rotateApiKey' | 'revokeAllApiKeys' | 'listApiKeyAuditEvents'>>;
  readonly configuration?: ConfigurationService;
  readonly intelligence?: IntelligenceService;
  /** Delivery read routes (`webhooks.deliveries.read`) are mounted only when the service provides them. */
  readonly webhooks?: Pick<WebhookService, 'createWebhookEndpoint' | 'listWebhookEndpoints' | 'disableWebhookEndpoint'> & Partial<Pick<WebhookService, 'readWebhookDeliveries' | 'readWebhookDelivery' | 'registerIntegration' | 'listIntegrations' | 'listInboundEvents' | 'disableIntegration' | 'rotateIntegrationCredential' | 'retryInboundEvent'>>;
  readonly jobs?: Pick<JobService, 'enqueue' | 'listJobs' | 'retry'>;
  readonly notifications?: Pick<NotificationService, 'notify' | 'get' | 'list' | 'deliveries' | 'markRead' | 'acknowledge' | 'dismiss' | 'delete' | 'retryDelivery'>;
  readonly files?: Pick<FileService, 'create' | 'list' | 'update' | 'delete'>;
  readonly schedules?: Pick<ScheduleService, 'create' | 'list' | 'disable'>;
}

export interface CreateManagementRouterOptions {
  /** The existing service instance. No services or persistence runtimes are created by this router. */
  readonly services: ManagementServices;
  /** The services' Policy Enforcement Point. Reads and identity branding go through it. */
  readonly authority: ServiceGateway;
  /** Authenticates the host request. Return null when no host identity is present. */
  readonly authenticate: ManagementAuthenticationAdapter;
  /** @deprecated Rejected with a migration error. AuthBoundry authorizes every operation through the gateway. */
  readonly authorize?: ManagementAuthorizationAdapter;
  /** Serve the packaged management UI and configuration routes. Defaults to true. */
  readonly includeConfiguration?: boolean;
  readonly includeUi?: boolean;
  /**
   * Prefix the packaged pages put in front of every request and navigation
   * link (`/_appport/...`, `/v1/...`, page routes). Default `''`: unchanged,
   * root-relative. Use the path this router is mounted at (`/services-admin`),
   * or the origin that serves it (`https://services.example.com`) when the
   * pages are shown on another origin; such a host must allow that origin
   * (CORS and its credentials) itself. Routes served by the router do not move.
   */
  readonly basePath?: string;
  /**
   * Registered management extensions (`services.extensions`). Their routes are mounted under
   * `/v1/extensions/<id>` behind `authenticate`, their pages join the UI, and each page is served
   * only to a caller the gateway allows every capability the page declares. Each must be bound to
   * this router's `authority`: an extension registered on another Services instance is refused.
   */
  readonly extensions?: readonly RegisteredServicesExtension[];
}

export class ManagementAuthenticationError extends Error {
  readonly status = 401;
  readonly code = 'UNAUTHENTICATED';
  constructor() { super('Authentication is required'); this.name = 'ManagementAuthenticationError'; }
}

/** @deprecated Denials are reported as ServiceAuthorityError with code DENIED. */
export class ManagementAuthorizationError extends Error {
  readonly status = 403;
  readonly code = 'FORBIDDEN';
  constructor(readonly capability: ApiKeyManagementCapability) {
    super(`The ${capability} capability is required`);
    this.name = 'ManagementAuthorizationError';
  }
}

/** Mount AppPort Services management routes into an existing authenticated Express host. */
export function createManagementRouter(options: CreateManagementRouterOptions): Router {
  if (options.authorize !== undefined) {
    throw new ServiceMigrationError('createManagementRouter no longer accepts an authorize adapter. Configure the AuthBoundry authorizer on the services; the router is a thin adapter.');
  }
  if (!options.authority) throw new Error('createManagementRouter requires the services\' authority (ServiceGateway)');
  const gateway = options.authority;
  const basePath = normalizeBasePath(options.basePath);
  const router = Router();

  router.use(jsonBody());
  router.use(rateLimit({ windowMs: 60_000, limit: 120, standardHeaders: 'draft-7', legacyHeaders: false }));

  router.use(async (req, _res, next) => {
    try {
      const identity = await options.authenticate(req);
      if (identity) req.auth = isVerifiedPrincipal(identity) ? identity : gateway.identify(identity) ?? undefined;
      next();
    } catch (error) { next(error); }
  });

  if (options.services.apiKeys) router.get('/api-keys', async (req, _res, next) => {
    try {
      const principal = requirePrincipal(req);
      // The packaged page drives all three operations; AuthBoundry must allow each.
      for (const capability of Object.values(API_KEY_MANAGEMENT_CAPABILITIES)) {
        await gateway.authorize(capability, principal, { type: 'api_key', tenantId: principal.tenantId });
      }
      next();
    } catch (error) { next(error); }
  });

  mountExistingServiceRoutes(router, options.services, gateway);

  const extensions = options.extensions ?? [];
  for (const registration of extensions) {
    // Only what createServices registered (validated, bound to its db and gateway) is mounted.
    if (!isRegisteredServicesExtension(registration)) throw new Error('Management extensions must be the ones createServices returned (services.extensions)');
    const { extension, context } = registration;
    // One host: the extension's capabilities live in this gateway, and it runs on this gateway's instance.
    if (context.gateway !== gateway) throw new Error(`Extension "${extension.id}" is registered with another Services instance; register it with createServices({ extensions }) on this host`);
    for (const capability of extension.capabilities ?? []) {
      if (!gateway.capability(capability.name)) throw new Error(`Extension "${extension.id}" capability "${capability.name}" is not known to this gateway`);
    }
    if (extension.routes) {
      const extensionRouter = Router();
      // Every extension route needs a host identity; the handler never sees an unauthenticated request.
      extensionRouter.use((req, _res, next) => next(req.auth ? undefined : new ManagementAuthenticationError()));
      extension.routes(extensionRouter, context);
      router.use(`/v1/extensions/${extension.id}`, extensionRouter);
    }
    if (options.includeUi !== false) {
      for (const page of extension.pages ?? []) {
        router.get(page.route, async (req, _res, next) => {
          try {
            const principal = requirePrincipal(req);
            // The page drives these operations; AuthBoundry must allow each, as for the built-in /api-keys page.
            for (const name of page.capabilities) {
              const capability = gateway.capability(name)!;
              await gateway.authorize(name, principal, { type: capability.authorization.resource, tenantId: principal.tenantId });
            }
            next();
          } catch (error) { next(error); }
        });
      }
    }
  }
  const registered = extensions.map((e) => e.extension);

  if (options.includeConfiguration !== false && options.services.configuration) {
    router.use('/v1/configuration', createConfigurationRouter(options.services.configuration));
  }
  if (options.includeConfiguration !== false && options.services.intelligence) {
    router.use('/v1/intelligence', createIntelligenceRouter(options.services.intelligence));
  }
  // AppPort/ui/1 discovery: the surfaces the pages below serve, described as
  // data. A host that serves no pages advertises none (404, as the protocol's own
  // server answers when no UI is advertised).
  const discovery = options.includeUi !== false
    ? createUiDiscoveryDocument(options.services, { includeConfiguration: options.includeConfiguration !== false, extensions: registered })
    : undefined;
  router.get(UI_DISCOVERY_PATH, (_req, res) => {
    res.set('Cache-Control', 'no-store');
    if (!discovery) { res.status(404).json({ error: { code: 'NOT_FOUND', message: 'No composable UI is advertised' } }); return; }
    res.json(discovery);
  });
  if (options.includeUi !== false) {
    // The navigation lists exactly the pages this host mounts.
    const ui = createConfigurationUiRouter({ pages: createUiPages(options.services, { includeConfiguration: options.includeConfiguration !== false, extensions: registered }), basePath });
    // The pages served are exactly the surfaces the contribution describes.
    const supportedUiPaths = new Set(
      createUiContribution(options.services, { includeConfiguration: options.includeConfiguration !== false, extensions: registered })?.surfaces.map((surface) => surface.route) ?? [],
    );
    router.use((req, res, next) => supportedUiPaths.has(req.path) ? ui(req, res, next) : next());
  }

  router.use(managementErrorHandler);
  return router;
}

export function managementErrorHandler(error: unknown, _req: Request, res: Response, _next: NextFunction): void {
  // The JSON parser's message quotes the body, which may be a credential value: never echo it.
  if (isBodyParseError(error)) {
    const status = Number((error as { status?: unknown }).status);
    res.status(status >= 400 && status < 500 ? status : 400).json({ error: { code: 'INVALID_INPUT', message: 'Request body could not be read as JSON' } });
    return;
  }
  if (isServiceAuthorityError(error)) {
    res.status(error.status).json({ error: { code: error.code, message: error.message } });
    return;
  }
  if (error instanceof ManagementAuthenticationError || error instanceof ManagementAuthorizationError) {
    res.status(error.status).json({ error: { code: error.code, message: error.message } });
    return;
  }
  if (error instanceof ConfigurationAuthorizationError) {
    res.status(403).json({ error: { code: 'FORBIDDEN', message: error.message } });
    return;
  }
  if (error instanceof ConfigurationValidationError) {
    res.status(400).json({ error: { code: 'INVALID_INPUT', message: error.message } });
    return;
  }
  if (error instanceof FileAuthorizationError || error instanceof NotificationAuthorizationError || error instanceof ScheduleAuthorizationError) {
    res.status(403).json({ error: { code: 'FORBIDDEN', message: error.message } });
    return;
  }
  const status = typeof error === 'object' && error && 'status' in error ? Number(error.status) : 500;
  const code = typeof error === 'object' && error && 'code' in error ? String(error.code) : 'MANAGEMENT_OPERATION_FAILED';
  const message = status < 500 && error instanceof Error ? error.message : 'Management operation failed';
  res.status(status).json({ error: { code, message } });
}

function mountExistingServiceRoutes(router: Router, services: ManagementServices, gateway: ServiceGateway): void {
  // Every route here names its parameters (`:id`), which Express 5 always gives as strings; only a wildcard gives an array.
  const handler = (work: (req: Request<Record<string, string>>, principal: VerifiedPrincipal) => Promise<{ status?: number; body?: unknown }>) =>
    async (req: Request<Record<string, string>>, res: Response, next: NextFunction) => {
      try {
        const principal = requirePrincipal(req);
        // Ownership comes from the verified principal; a different caller-supplied tenant is refused, not ignored.
        if (req.body?.tenantId !== undefined && req.body.tenantId !== principal.tenantId) {
          throw new ServiceAuthorityError('DENIED', 'Cross-tenant service operation denied', { reason: 'tenant_mismatch' });
        }
        const result = await work(req, principal);
        const status = result.status ?? 200;
        if (status === 204) res.status(204).end();
        else res.status(status).json(result.body);
      } catch (error) { next(error); }
    };
  // Tenant-keyed observation APIs are wrapped in an explicit AuthBoundry read authorization.
  const read = <T>(capability: string, type: string, principal: VerifiedPrincipal, work: () => Promise<T>) =>
    gateway.execute(capability, principal, { type, tenantId: principal.tenantId }, { service: type }, async () => ownedBy(gateway.application, await work()) as T);

  if (services.apiKeys) {
    const keys = services.apiKeys;
    router.get('/_appport/api/keys', handler(async (_req, principal) => ({ body: (await read('apikeys.read', 'api_key', principal, () => keys.listApiKeys(principal.tenantId))).filter((key) => !key.revokedAt) })));
    router.post('/_appport/api/keys', handler(async (req, principal) => ({ status: 201, body: await keys.createApiKey({ name: requiredText(req.body?.name, 'name'), ...(req.body?.scopes === undefined ? {} : { scopes: stringList(req.body.scopes, 'scopes') }), ...(req.body?.restrictions === undefined ? {} : { restrictions: objectValue(req.body.restrictions, 'restrictions') as never }), ...(req.body?.expiresAt === undefined ? {} : { expiresAt: dateValue(req.body.expiresAt, 'expiresAt') }), ...(req.body?.tenantId === undefined ? {} : { tenantId: req.body.tenantId }), ...(req.body?.createdBy === undefined ? {} : { createdBy: req.body.createdBy }) }, principal) })));
    router.delete('/_appport/api/keys/:id', handler(async (req, principal) => { await keys.revokeApiKey({ id: req.params.id }, principal); return { status: 204 }; }));
    if (keys.updateApiKey) {
      const update = keys.updateApiKey.bind(keys);
      router.patch('/_appport/api/keys/:id', handler(async (req, principal) => ({ body: found(await update({ id: req.params.id, ...(req.body?.name === undefined ? {} : { name: requiredText(req.body.name, 'name') }), ...(req.body?.restrictions === undefined ? {} : { restrictions: req.body.restrictions === null ? null : objectValue(req.body.restrictions, 'restrictions') as never }), ...(req.body?.expiresAt === undefined ? {} : { expiresAt: req.body.expiresAt === null ? null : dateValue(req.body.expiresAt, 'expiresAt') }) }, principal)) })));
    }
    if (keys.rotateApiKey) {
      const rotate = keys.rotateApiKey.bind(keys);
      router.post('/_appport/api/keys/:id/rotate', handler(async (req, principal) => ({ status: 201, body: found(await rotate({ id: req.params.id, ...(req.body?.overlapSeconds === undefined ? {} : { overlapSeconds: nonNegativeInteger(req.body.overlapSeconds, 'overlapSeconds') }) }, principal)) })));
    }
    if (keys.revokeAllApiKeys) {
      const revokeAll = keys.revokeAllApiKeys.bind(keys);
      router.post('/_appport/api/keys/revoke-all', handler(async (req, principal) => ({ body: await revokeAll({ ...(req.body?.createdBy === undefined ? {} : { createdBy: requiredText(req.body.createdBy, 'createdBy') }) }, principal) })));
    }
    if (keys.listApiKeyAuditEvents) {
      const audit = keys.listApiKeyAuditEvents.bind(keys);
      router.get('/_appport/api/keys/:id/audit', handler(async (req, principal) => ({ body: await audit({ credentialId: req.params.id, ...(typeof req.query.limit === 'string' ? { limit: Number(req.query.limit) } : {}), ...(typeof req.query.after === 'string' ? { after: req.query.after } : {}) }, principal) })));
    }
  }
  if (services.webhooks) {
    const hooks = services.webhooks;
    router.get('/_appport/webhooks', handler(async (_req, principal) => ({ body: await read('webhooks.read', 'webhook_endpoint', principal, () => hooks.listWebhookEndpoints(principal.tenantId)) })));
    router.post('/_appport/webhooks', handler(async (req, principal) => ({ status: 201, body: await hooks.createWebhookEndpoint({ url: requiredText(req.body?.url, 'url'), events: stringList(req.body?.events, 'events'), signingCredentialRef: requiredText(req.body?.signingCredentialRef, 'signingCredentialRef') }, principal) })));
    router.delete('/_appport/webhooks/:id', handler(async (req, principal) => { await hooks.disableWebhookEndpoint({ id: req.params.id }, principal); return { status: 204 }; }));
    if (hooks.readWebhookDeliveries) {
      const deliveries = hooks.readWebhookDeliveries.bind(hooks);
      router.get('/_appport/webhooks/deliveries', handler(async (req, principal) => ({ body: await deliveries({
        ...(typeof req.query.endpointId === 'string' ? { endpointId: req.query.endpointId } : {}),
        ...(typeof req.query.status === 'string' ? { status: req.query.status as never } : {}),
        ...(typeof req.query.limit === 'string' ? { limit: Number(req.query.limit) } : {}),
      }, principal) })));
    }
    if (hooks.readWebhookDelivery) {
      const delivery = hooks.readWebhookDelivery.bind(hooks);
      router.get('/_appport/webhooks/deliveries/:id', handler(async (req, principal) => ({ body: foundDelivery(await delivery({ id: req.params.id }, principal)) })));
    }
    // Inbound integrations: who may send this application events, verified by which credential
    // reference (never its secret), and what became of each event. Each route is its own capability.
    if (hooks.registerIntegration && hooks.listIntegrations && hooks.listInboundEvents && hooks.disableIntegration && hooks.rotateIntegrationCredential && hooks.retryInboundEvent) {
      const h = hooks as Required<typeof hooks>;
      router.get('/_appport/webhooks/integrations', handler(async (_req, principal) => ({ body: await h.listIntegrations({}, principal) })));
      router.post('/_appport/webhooks/integrations', handler(async (req, principal) => ({ status: 201, body: await h.registerIntegration({ provider: requiredText(req.body?.provider, 'provider'), signingCredentialRef: requiredText(req.body?.signingCredentialRef, 'signingCredentialRef') }, principal) })));
      router.delete('/_appport/webhooks/integrations/:id', handler(async (req, principal) => ({ body: await h.disableIntegration({ id: req.params.id }, principal) })));
      router.post('/_appport/webhooks/integrations/:id/rotate', handler(async (req, principal) => ({ body: await h.rotateIntegrationCredential({ id: req.params.id, signingCredentialRef: requiredText(req.body?.signingCredentialRef, 'signingCredentialRef') }, principal) })));
      router.get('/_appport/webhooks/integrations/:id/events', handler(async (req, principal) => ({ body: await h.listInboundEvents({
        integrationId: req.params.id,
        ...(typeof req.query.state === 'string' ? { state: req.query.state as never } : {}),
        ...(typeof req.query.limit === 'string' ? { limit: Number(req.query.limit) } : {}),
      }, principal) })));
      router.post('/_appport/webhooks/integrations/:id/events/:eventId/retry', handler(async (req, principal) => ({ body: await h.retryInboundEvent({ integrationId: req.params.id, eventId: req.params.eventId }, principal) })));
    }
  }
  if (services.jobs) {
    const jobs = services.jobs;
    router.get('/_appport/jobs', handler(async (_req, principal) => ({ body: await read('jobs.read', 'job', principal, () => jobs.listJobs(principal.tenantId)) })));
    router.post('/_appport/jobs', handler(async (req, principal) => ({ status: 201, body: await jobs.enqueue({ type: requiredText(req.body?.type, 'type'), payload: objectValue(req.body?.payload ?? {}, 'payload'), ...(req.body?.maxAttempts === undefined ? {} : { maxAttempts: nonNegativeInteger(req.body.maxAttempts, 'maxAttempts') }) }, principal) })));
    router.post('/_appport/jobs/:id/retry', handler(async (req, principal) => ({ body: await jobs.retry(principal.tenantId, req.params.id, principal) })));
  }
  if (services.schedules) {
    const schedules = services.schedules;
    router.get('/_appport/schedules', handler(async (_req, principal) => ({ body: await schedules.list(principal.tenantId, principal) })));
    router.post('/_appport/schedules', handler(async (req, principal) => ({ status: 201, body: await schedules.create({ type: requiredText(req.body?.type, 'type'), payload: objectValue(req.body?.payload ?? {}, 'payload'), interval: requiredText(req.body?.interval, 'interval'), ...(req.body?.createdBy === undefined ? {} : { createdBy: req.body.createdBy }) }, principal) })));
    router.delete('/_appport/schedules/:id', handler(async (req, principal) => ({ body: await schedules.disable(principal.tenantId, req.params.id, principal) })));
  }
  if (services.files) {
    const files = services.files;
    router.get('/_appport/files', handler(async (req, principal) => ({ body: await files.list(principal.tenantId, principal, { ...(typeof req.query.owner === 'string' ? { owner: req.query.owner } : {}) }) })));
    router.post('/_appport/files', handler(async (req, principal) => ({ status: 201, body: await files.create({ ...(typeof req.body?.owner === 'string' ? { owner: req.body.owner } : {}), name: requiredText(req.body?.name, 'name'), size: nonNegativeInteger(req.body?.size, 'size'), storageKey: requiredText(req.body?.storageKey, 'storageKey'), ...(req.body?.contentType === undefined ? {} : { contentType: requiredText(req.body.contentType, 'contentType') }), ...(req.body?.checksum === undefined ? {} : { checksum: requiredText(req.body.checksum, 'checksum') }), ...(req.body?.metadata === undefined ? {} : { metadata: objectValue(req.body.metadata, 'metadata') }) }, principal) })));
    const updateFile = handler(async (req, principal) => ({ body: await files.update({ id: req.params.id, ...(req.body?.name === undefined ? {} : { name: requiredText(req.body.name, 'name') }), ...(req.body?.storageKey === undefined ? {} : { storageKey: requiredText(req.body.storageKey, 'storageKey') }), ...(req.body?.size === undefined ? {} : { size: nonNegativeInteger(req.body.size, 'size') }), ...(req.body?.contentType === undefined ? {} : { contentType: requiredText(req.body.contentType, 'contentType') }), ...(req.body?.checksum === undefined ? {} : { checksum: requiredText(req.body.checksum, 'checksum') }), ...(req.body?.metadata === undefined ? {} : { metadata: objectValue(req.body.metadata, 'metadata') }) }, principal) }));
    router.patch('/_appport/files/:id', updateFile);
    router.put('/_appport/files/:id', updateFile);
    router.delete('/_appport/files/:id', handler(async (req, principal) => { await files.delete(principal.tenantId, req.params.id, principal); return { status: 204 }; }));
  }
  if (services.notifications) {
    const notifications = services.notifications;
    router.get('/_appport/notifications', handler(async (req, principal) => ({ body: await notifications.list(principal.tenantId, notificationListOptions(req.query), principal) })));
    router.post('/_appport/notifications', handler(async (req, principal) => {
      const result = await notifications.notify({ ...objectValue(req.body ?? {}, 'body'), tenantId: principal.tenantId } as never, principal);
      return { status: result.created ? 201 : 200, body: { notification: result.notification, deliveries: result.deliveries } };
    }));
    router.get('/_appport/notifications/:id', handler(async (req, principal) => ({ body: await notifications.get(principal.tenantId, req.params.id, principal) })));
    router.get('/_appport/notifications/:id/deliveries', handler(async (req, principal) => ({ body: { items: await notifications.deliveries(principal.tenantId, req.params.id, principal) } })));
    router.post('/_appport/notifications/:id/read', handler(async (req, principal) => ({ body: await notifications.markRead(principal.tenantId, req.params.id, principal) })));
    router.post('/_appport/notifications/:id/acknowledge', handler(async (req, principal) => ({ body: await notifications.acknowledge(principal.tenantId, req.params.id, principal) })));
    router.post('/_appport/notifications/:id/dismiss', handler(async (req, principal) => ({ body: await notifications.dismiss(principal.tenantId, req.params.id, principal) })));
    router.post('/_appport/notifications/:id/deliveries/:channel/retry', handler(async (req, principal) => ({ body: await notifications.retryDelivery(principal.tenantId, req.params.id, req.params.channel, principal) })));
    router.delete('/_appport/notifications/:id', handler(async (req, principal) => { await notifications.delete(principal.tenantId, req.params.id, principal); return { status: 204 }; }));
  }
}

function requirePrincipal(request: Request): VerifiedPrincipal {
  if (!request.auth) throw new ManagementAuthenticationError();
  return request.auth;
}

function requiredText(value: unknown, property: string): string {
  if (typeof value !== 'string' || !value.trim()) throw inputError(`${property} must be a non-empty string`);
  return value;
}

function stringList(value: unknown, property: string): string[] {
  if (!Array.isArray(value) || value.some((entry) => typeof entry !== 'string')) throw inputError(`${property} must be an array of strings`);
  return value;
}

function objectValue(value: unknown, property: string): Record<string, unknown> {
  if (!value || typeof value !== 'object' || Array.isArray(value)) throw inputError(`${property} must be an object`);
  return value as Record<string, unknown>;
}

function nonNegativeInteger(value: unknown, property: string): number {
  if (!Number.isInteger(value) || Number(value) < 0) throw inputError(`${property} must be a non-negative integer`);
  return Number(value);
}

function dateValue(value: unknown, property: string): Date {
  const date = typeof value === 'string' ? new Date(value) : undefined;
  if (!date || Number.isNaN(date.getTime())) throw inputError(`${property} must be an ISO 8601 date string`);
  return date;
}

function found<T>(value: T | null): T {
  if (value === null) throw Object.assign(new Error('API key not found'), { status: 404, code: 'NOT_FOUND' });
  return value;
}

function foundDelivery<T>(value: T | null): T {
  if (value === null) throw Object.assign(new Error('Webhook delivery not found'), { status: 404, code: 'NOT_FOUND' });
  return value;
}

function stringQuery(value: unknown): string | undefined {
  return typeof value === 'string' ? value : undefined;
}

function inputError(message: string): Error & { status: number; code: string } {
  return Object.assign(new Error(message), { status: 400, code: 'INVALID_INPUT' });
}
