/**
 * The same path as presence.test.mjs, with a real Apple account and people who take part. It sends real iMessages, says
 * that one was read and that the account types, so it asks before the first of it, and it is never part of CI.
 *
 *   BRIDGE=/path/to/appport-imessage-bridge STATE=~/.imsg RECIPIENT=+15550100 SECOND=ann@example.com node live-presence.mjs
 *
 * STATE and RECIPIENT as for live.mjs, which should have succeeded before. Both people have agreed to it, have an iPhone at
 * hand, and can be asked what it shows. It changes no setting of anyone's, and asks how theirs is: whether someone sends
 * read receipts is theirs to decide, under Settings > Apps > Messages or in the one conversation.
 *
 * Nothing in this path has been seen to work with Apple before this has run. A step that says `"ok":false` is a result
 * too: keep it. Prints one line of JSON per step, without what was said or by whom. `saidBy` marks what a person saw; the
 * rest is what this host was told.
 */
import { live, sleep } from "./support.mjs";

const SECOND = process.env.SECOND ?? (console.error("SECOND is not set. See the top of the file."), process.exit(64));

await live("host.mjs", async ({ recipient, rehearsal, ask, tell, step, client, account, connected, bridge, next, answer }) => {
  const word = Math.random().toString(36).slice(2, 7);
  // How long something is waited for that may well not come.
  const PATIENCE = rehearsal ? 4_000 : 120_000;
  const call = (name, input = {}, key) => client().call(`imessage.${name}`, { account: "support", ...input }, key ? { idempotencyKey: `live-${word}-${key}` } : undefined);
  const yes = async (question) => (await ask(`${question} Type yes or no.`)) === "yes";
  const seenBy = async (name, question, facts) => step(name, { ok: await yes(question), saidBy: "the person", ...facts });
  const event = (name, more = () => true) => (e) => e.event.name === `imessage.message.${name}` && more(e.payload.data);
  /** Asks until it is so, or for as long as is worth it. */
  async function eventually(look, ms = PATIENCE) {
    for (const end = Date.now() + ms; ; await sleep(300)) { const found = await look(); if (found || Date.now() > end) return found || null; }
  }
  const people = async (what, message) => (await call(`messages.${what}`, { message })).participants;
  const states = (list) => list.map(({ addressed, state, at }) => ({ addressed, state, appleSaysWhen: at !== undefined }));
  /** Everything that is told of typing until `enough`, with the seconds since the last. */
  let cursor;
  const listen = async () => { const page = await call("presence.typing", cursor ? { cursor, waitMs: 1_000 } : {}); cursor = page.cursor; return page; };
  async function follow(enough, ms = PATIENCE) {
    const told = [];
    let last = Date.now();
    await eventually(async () => {
      for (const e of (await listen()).events) { told.push({ what: e.type.split(".").at(-1), ...(e.data.reason ? { reason: e.data.reason } : {}), after: Math.round((Date.now() - last) / 1000) }); last = Date.now(); }
      return enough(told);
    }, ms);
    return told;
  }

  step("2. what this account offers", (await account()).interactions);
  const first = await call("messages.send", { to: [recipient], text: `AppPort test ${word}. Please do not open this yet.` }, "first");
  const atOnce = await people("delivery", first.id);
  const arrived = await eventually(async () => { const list = await people("delivery", first.id); return list.some((p) => p.state === "delivered") && list; });
  step("3. a message accepted by Apple, and then on the person's device", { ok: arrived !== null, message: first.id, atOnce: states(atOnce), then: arrived && states(arrived) });

  const receipts = await yes("Does their iPhone send read receipts in this conversation? Leave it as it is.");
  tell("Please ask them to open the message now.");
  const read = await eventually(async () => { const list = await people("read.receipts", first.id); return list.some((p) => p.state === "read") && list; });
  step(receipts ? "4. that they read it, from someone who sends read receipts" : "4. that they read it, from someone who sends no read receipts: nothing is heard", { ok: receipts === (read !== null), read: read && states(read) });

  await listen();
  tell("Please ask them to begin a message and delete it again after a few seconds, without sending it.");
  const typed = await follow((t) => t.some((e) => e.what === "stopped"));
  step("5. that they type, and stop", { ok: typed.map((e) => e.what).join() === "started,stopped" && typed[1].reason === "stopped", told: typed });
  tell("Now ask them to type one word, leave it there, and not touch the iPhone until you say so.");
  const left = await follow((t) => t.some((e) => e.what === "stopped"));
  step("6. that they type, and leave it: how it ends", { ok: left[0]?.what === "started", told: left });
  tell("Please ask them to write an answer and send it (5 minutes).");
  const { payload: { data: said } } = await next("the answer", answer([]), 5);
  const after = await follow((t) => t.some((e) => e.what === "stopped"), PATIENCE / 4);
  step("7. an answer, and what is told of typing with it", { message: said.id, told: after });

  const theirs = { conversation: said.conversation.id, message: said.id };
  const quiet = await yes("Does it say nothing of Read under the answer that they have just sent?");
  const mark = await call("messages.read.mark", theirs, "mark");
  await seenBy("8. their answer marked as read, only when asked", "And does it say Read there now?", { notBefore: quiet, status: mark.status });
  const on = await call("presence.typing.start", { conversation: theirs.conversation }, "start");
  await seenBy("9. that the account types, seen", "Do they see that someone is typing?", { status: on.status });
  const off = await call("presence.typing.stop", { conversation: theirs.conversation }, "stop");
  await seenBy("10. that it has stopped, seen", "Is that gone again?", { status: off.status });

  const group = await call("messages.send", { to: [recipient, SECOND], text: `AppPort test ${word}: both of you. Please do not open this yet.` }, "group");
  const both = await eventually(async () => { const list = await people("delivery", group.id); return list.filter((p) => p.state === "delivered").length === 2 && list; });
  step("11. a message to a group, on each of the two devices", { ok: both !== null, then: states(both ?? (await people("delivery", group.id))) });
  tell("Please ask only the first of them to open that one.");
  const some = await eventually(async () => { const list = await people("read.receipts", group.id); return list.some((p) => p.state === "read") && list; });
  // Whether iPhones say so in a group at all is not known here. Whoever is named must be the one who did it.
  step("12. that one of the two read it", { ok: some === null || states(some).filter((p) => p.state === "read").length === 1, read: states(some ?? (await people("read.receipts", group.id))) });

  const late = await call("messages.send", { conversation: theirs.conversation, text: `And one more (${word}).` }, "late");
  await bridge.kill();
  await ask("The bridge is stopped. Ask them to open that message, to type something and leave it there, and press Enter when they have.");
  bridge.start();
  await connected();
  const missed = await next("a receipt", event("delivered", (d) => d.message === late.id), 5).catch(() => null);
  const stale = await listen();
  step("13. what happened while the bridge was stopped", { ok: missed !== null, event: missed?.eventId, typing: stale.typing.length, told: stale.events.length });
  step("14. ordinary messages go on", { message: (await call("messages.send", { conversation: first.conversation.id, text: `That was all, thank you (${word}).` }, "last")).id });
}, { as: "companion", others: [SECOND] });
