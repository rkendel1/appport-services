/** An application written to the contract alone. It cannot tell which store it runs on, and is never told. */
import { classifyOutcome, type JsonValue } from "@appport/protocol";
import type { DurableStateCall } from "@appport/testing/durable-state";

interface Show { seats: number; sold: number }
type Record_ = { version: string; value: Show } | null;

/** A read that got no answer is simply made again. */
export async function read(call: DurableStateCall, capability: "state.read" | "state.query", input: Record<string, JsonValue>): Promise<unknown> {
  for (let attempt = 0; ; attempt += 1) {
    try {
      return await call(capability, input);
    } catch (error) {
      if (attempt === 100 || classifyOutcome(error).kind !== "unknown") throw error;
      await new Promise((resolve) => setTimeout(resolve, 20));
    }
  }
}

export async function open(call: DurableStateCall, show: string, seats: number) {
  await call("state.commit", { writes: [{ collection: "shows", id: show, value: { seats, sold: 0 }, when: { absent: true } }] }, { idempotencyKey: `open-${show}` });
}

/** Sells one seat for an order, once, however often it is called and whoever else is selling. */
export async function sell(call: DurableStateCall, show: string, order: string): Promise<"sold" | "sold out"> {
  for (let attempt = 0; ; attempt += 1) {
    const ticket = (await read(call, "state.read", { collection: "tickets", id: order })) as { record: unknown };
    if (ticket.record) return "sold";
    const { record } = (await read(call, "state.read", { collection: "shows", id: show })) as { record: Record_ };
    if (!record || record.value.sold >= record.value.seats) return "sold out";
    const writes: JsonValue[] = [
      { collection: "shows", id: show, value: { ...record.value, sold: record.value.sold + 1 }, when: { version: record.version } },
      { collection: "tickets", id: order, value: { show }, when: { absent: true } }
    ];
    try {
      await call("state.commit", { writes }, { idempotencyKey: `sell-${order}-${attempt}` });
      return "sold";
    } catch (error) {
      // Somebody else was first, or the answer was lost: either way the records say what is true now.
      const reason = (error as { details?: { reason?: string } }).details?.reason;
      if (attempt === 200 || (classifyOutcome(error).kind !== "unknown" && reason !== "VERSION_MISMATCH")) throw error;
    }
  }
}
