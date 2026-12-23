/** Asking the plant, from an action, on either host. */
import { s } from "@feltdb/feltkit";
import { api } from "./_generated/api.js";
import { app } from "./app.js";

type Error = { code: string; message: string; details?: { reason?: string; invocationId?: string } };
export type Answer =
  | { outcome: "succeeded"; value: any; provider?: Record<string, unknown>; receipt?: (Record<string, unknown> & { principalId?: string | null }) | null }
  | { outcome: "failed" | "refused"; error: Error; provider?: Record<string, unknown>; receipt?: Record<string, unknown> | null }
  | { outcome: "unknown"; error?: Error; provider?: Record<string, unknown>; receipt?: Record<string, unknown> | null };
export type Ask = (name: string, input: Record<string, unknown>, options: { idempotencyKey: string }) => Promise<Answer>;

/**
 * An action on AppBoundry has `ctx.capabilities`. FeltKit 0.6.13 gives it to mutations only, so there the call goes
 * through one that writes nothing.
 */
export function plant(ctx: { runMutation: (fn: any, args: any) => Promise<any> }): Ask {
  const direct = (ctx as { capabilities?: { invoke: Ask } }).capabilities;
  return direct ? (name, input, options) => direct.invoke(name, input, options) : (name, input, { idempotencyKey }) => ctx.runMutation(api.plant.invoke, { name, input, idempotencyKey });
}

export const invoke = app.mutation({
  access: "plant.ask", visibility: "internal",
  args: { name: s.string(), input: s.record(s.unknown()), idempotencyKey: s.string() }, returns: s.unknown(),
  handler: (ctx, { name, input, idempotencyKey }): Promise<unknown> => ctx.capabilities.invoke(name, input, { idempotencyKey }),
});

/**
 * A mutation, again if another changed what it read before it could commit: nothing of it was written then. An answer from
 * the plant is only heard once, so writing it down is not left to chance.
 */
export async function written<T>(ctx: { runMutation: (fn: any, args: any) => Promise<any> }, fn: unknown, args: unknown): Promise<T> {
  for (let again = 0; ; again++) {
    try { return await ctx.runMutation(fn, args); } catch (error) { if ((error as { code?: string }).code !== "CONFLICT" || again >= 9) throw error; }
  }
}
