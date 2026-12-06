/**
 * The typed facade (RFC 0001 §6): sugar over the host's registry call, never a second execution path.
 *
 *   const out = await stripeClient(ctx).customers.create({ email, reference: { key: "accountId", value: id } }, { idempotencyKey: `customer:${id}` });
 *   // = ctx.integrations.invoke("stripe.customers.create", input, { idempotencyKey })
 *
 * @experimental The host side (FeltKit `ctx.integrations.invoke` for provider capabilities, connections and
 * `onBehalfOf`) lands in RFC 0001 phase 3; this facade follows FeltKit's current `invoke(capability, input, options)`
 * signature and may change with it.
 */
import type * as S from "./schemas.js";
import type { StripeCheckoutSession, StripeCustomer, StripeEvent, StripeList, StripePaymentIntent, StripePaymentMethod, StripeRefund, StripeSubscription } from "./schemas.js";

/** The host's invoker (FeltKit's `ctx.integrations`). */
export interface IntegrationInvoker {
  invoke(capability: string, input: Record<string, unknown>, options?: { idempotencyKey?: string; onBehalfOf?: string }): Promise<unknown>;
}

/** Options for a consequential call: the key is required, derived from the intent by the caller. */
export interface EffectOptions {
  readonly idempotencyKey: string;
  readonly onBehalfOf?: string;
}
export interface ReadOptions {
  readonly onBehalfOf?: string;
}

export interface StripeClient {
  readonly customers: {
    create(input: S.CustomersCreateInput, options: EffectOptions): Promise<StripeCustomer>;
    retrieve(input: { id: string }, options?: ReadOptions): Promise<StripeCustomer | null>;
    search(input: S.CustomersSearchInput, options?: ReadOptions): Promise<StripeList<StripeCustomer>>;
  };
  readonly checkout: {
    readonly sessions: {
      create(input: S.CheckoutSessionsCreateInput, options: EffectOptions): Promise<StripeCheckoutSession>;
      retrieve(input: { id: string }, options?: ReadOptions): Promise<StripeCheckoutSession>;
      list(input: S.CheckoutSessionsListInput, options?: ReadOptions): Promise<StripeList<StripeCheckoutSession>>;
    };
  };
  readonly paymentIntents: {
    create(input: S.PaymentIntentsCreateInput, options: EffectOptions): Promise<StripePaymentIntent>;
    retrieve(input: { id: string }, options?: ReadOptions): Promise<StripePaymentIntent>;
    search(input: S.PaymentIntentsSearchInput, options?: ReadOptions): Promise<StripeList<StripePaymentIntent>>;
  };
  readonly paymentMethods: {
    retrieve(input: { id: string }, options?: ReadOptions): Promise<StripePaymentMethod | null>;
  };
  readonly refunds: {
    create(input: S.RefundsCreateInput, options: EffectOptions): Promise<StripeRefund>;
    list(input: S.RefundsListInput, options?: ReadOptions): Promise<StripeList<StripeRefund>>;
  };
  readonly subscriptions: {
    create(input: S.SubscriptionsCreateInput, options: EffectOptions): Promise<StripeSubscription>;
    cancel(input: S.SubscriptionsCancelInput, options: EffectOptions): Promise<StripeSubscription>;
    retrieve(input: { id: string }, options?: ReadOptions): Promise<StripeSubscription>;
    search(input: S.SubscriptionsSearchInput, options?: ReadOptions): Promise<StripeList<StripeSubscription>>;
  };
  readonly events: {
    list(input: S.EventsListInput, options?: ReadOptions): Promise<StripeList<StripeEvent>>;
    retrieve(input: { id: string }, options?: ReadOptions): Promise<StripeEvent>;
  };
}

/**
 * The typed facade over `ctx.integrations.invoke`. A consequential call without an idempotency key is refused here,
 * before anything is sent (the host refuses it too).
 *
 * @experimental until RFC 0001 phase 3 (FeltKit host) lands.
 */
export function stripeClient(ctx: { readonly integrations: IntegrationInvoker }): StripeClient {
  const invoker = ctx?.integrations;
  if (!invoker || typeof invoker.invoke !== "function") throw new TypeError("stripeClient(ctx) needs ctx.integrations.invoke (a FeltKit context)");
  const read = (capability: string) => (input: object, options?: ReadOptions) => invoker.invoke(capability, input as Record<string, unknown>, options?.onBehalfOf !== undefined ? { onBehalfOf: options.onBehalfOf } : {}) as Promise<never>;
  const effect = (capability: string) => (input: object, options: EffectOptions) => {
    if (!options || typeof options.idempotencyKey !== "string" || !options.idempotencyKey) {
      return Promise.reject(new TypeError(`${capability} needs { idempotencyKey }: derive it from the intent (e.g. charge:<invoice>:<attempt>); the package never invents one`));
    }
    return invoker.invoke(capability, input as Record<string, unknown>, { idempotencyKey: options.idempotencyKey, ...(options.onBehalfOf !== undefined ? { onBehalfOf: options.onBehalfOf } : {}) }) as Promise<never>;
  };
  return Object.freeze({
    customers: Object.freeze({ create: effect("stripe.customers.create"), retrieve: read("stripe.customers.retrieve"), search: read("stripe.customers.search") }),
    checkout: Object.freeze({ sessions: Object.freeze({ create: effect("stripe.checkout.sessions.create"), retrieve: read("stripe.checkout.sessions.retrieve"), list: read("stripe.checkout.sessions.list") }) }),
    paymentIntents: Object.freeze({ create: effect("stripe.paymentintents.create"), retrieve: read("stripe.paymentintents.retrieve"), search: read("stripe.paymentintents.search") }),
    paymentMethods: Object.freeze({ retrieve: read("stripe.paymentmethods.retrieve") }),
    refunds: Object.freeze({ create: effect("stripe.refunds.create"), list: read("stripe.refunds.list") }),
    subscriptions: Object.freeze({ create: effect("stripe.subscriptions.create"), cancel: effect("stripe.subscriptions.cancel"), retrieve: read("stripe.subscriptions.retrieve"), search: read("stripe.subscriptions.search") }),
    events: Object.freeze({ list: read("stripe.events.list"), retrieve: read("stripe.events.retrieve") })
  }) as StripeClient;
}
