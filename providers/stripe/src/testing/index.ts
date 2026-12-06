/**
 * `@appport/stripe/testing`: the simulator, Stripe's test cards, the webhook payload signer, the hosted-checkout
 * helper and an in-process harness. For tests and local development only: the main entry never imports this
 * module, and a production path should load it, if at all, by dynamic import. This is the whole public surface of
 * the subpath (README "Public API").
 */
export { StripeSimulator, TEST_CARDS, type Deliver, type SimulatorFault, type SimulatorOptions, type SimulatorRequest } from "./simulator.js";
export { signStripePayload } from "../webhooks.js";
export { createStripeHarness, simulatorConnection, StripeCallError, type StripeHarness } from "./harness.js";
import type { StripeSimulator } from "./simulator.js";

/**
 * Completes a hosted checkout as a person would (pay, or save a card, with a test card) and waits for the events it
 * produces to be delivered. Answers where the page redirects and whether the card was accepted.
 */
export async function completeCheckout(simulator: StripeSimulator, sessionId: string, card = "pm_card_visa"): Promise<{ redirect: string; status: "complete" | "declined" }> {
  const result = simulator.completeCheckout(sessionId, card);
  await simulator.settled();
  return result;
}
