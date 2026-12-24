/**
 * The same path as slice.test.mjs, with a real Apple account and a person who answers. It sends real iMessages, so it
 * asks before the first one, and it is never part of CI.
 *
 *   BRIDGE=/path/to/appport-imessage-bridge STATE=~/.imsg RECIPIENT=+15550100 node live.mjs
 *
 * STATE: the directory `imsg setup` and `imsg register` made, for an account you may use for tests.
 * RECIPIENT: the number or address of someone who has agreed to take part and has their phone at hand.
 *
 * Prints one line of JSON per step, without what was said or by whom: keep that as the evidence.
 */
import { existsSync, readdirSync } from "node:fs";
import { join } from "node:path";
import { live, sleep } from "./support.mjs";

await live("host.mjs", async ({ state, recipient, rehearsal, ask, tell, step, until, client, account, connected, host, bridge, next, answer, seen, MINUTES }) => {
  const inbox = join(state, "appport/inbox");
  const waiting = () => (existsSync(inbox) ? readdirSync(inbox).filter((f) => f !== "seen" && !f.endsWith(".part")).length : 0);

  const word = Math.random().toString(36).slice(2, 7);
  const sent = await client().call("imessage.messages.send", { account: "support", to: [recipient], text: `AppPort test ${word}. Please answer with anything.` }, { idempotencyKey: `live-${word}-${Date.now()}` });
  step("3. outbound message, accepted", { message: sent.id, at: sent.at });
  const delivered = await next("the delivery receipt", (e) => e.event.name === "imessage.message.delivered" && e.payload.data.message === sent.id, 3).catch(() => null);
  step("3. outbound message, delivered to the device", { ok: delivered !== null, event: delivered?.eventId });

  tell("Waiting for the answer (5 minutes).");
  const first = await next("the answer", answer([]), 5);
  step("4. inbound message, as an AppPort event", { event: first.eventId, message: first.payload.data.id, sameHandle: first.payload.data.sender === sent.conversation.id });

  const pid = bridge.child.pid;
  const hold = Number(process.env.HOLD_MINUTES ?? 10);
  tell(`Holding the connection for ${hold} minutes. Nothing to do.`);
  for (const end = Date.now() + hold * MINUTES; Date.now() < end; await sleep(Math.min(5000, hold * MINUTES))) if ((await account()).state !== "connected") throw new Error("the connection was lost while it was held");
  step("2. persistent connection", { minutes: hold, sameProcess: bridge.child.pid === pid && bridge.child.exitCode === null, reconnections: (bridge.log.match(/^disconnected/gm) ?? []).length });

  // Nobody takes what arrives, so what is kept is the bridge's own doing. Which comes first, the disk or the
  // acknowledgment, cannot be seen from here: bridge.test.mjs shows that, on the local courier.
  await host.kill();
  await until("the inbox to be empty", () => waiting() === 0, 5000);
  tell("Please ask the recipient to send a second message now (5 minutes).");
  await until("the second message on disk", () => waiting() > 0, 5 * MINUTES);
  await bridge.kill();
  step("5. on disk before anyone took it, and the bridge killed", { files: waiting() });

  await ask("The bridge is stopped. Ask the recipient to send a third message, and press Enter when they have.");
  bridge.start();
  await host.up();
  await connected();
  const second = await next("the second message", answer([first.eventId]), 2);
  const third = await next("the third message", answer([first.eventId, second.eventId]), 5);
  await sleep(rehearsal ? 500 : 30_000);
  await next("", () => true, 1);
  const ids = seen.filter(answer([])).map((e) => e.payload.data.id);
  if (new Set(ids).size !== ids.length) throw new Error("a message reached the application under two event ids");
  step("6. recovered after the restart, each once", { fromDisk: second.eventId, sentWhileStopped: third.eventId, received: ids.length });
  await until("the inbox to be empty", () => waiting() === 0, 10_000);
  step("7. every event above was read over AppPort, and the bridge kept none", { events: seen.length });
});
