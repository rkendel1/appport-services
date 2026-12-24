/**
 * The same path as interactions.test.mjs, with a real Apple account and a person who takes part. It sends real iMessages,
 * reacts to them, edits them and takes one back, so it asks before the first one, and it is never part of CI. It touches
 * only messages that it has sent itself, and the answer that it asks for.
 *
 *   BRIDGE=/path/to/appport-imessage-bridge STATE=~/.imsg RECIPIENT=+15550100 node live-interactions.mjs
 *
 * STATE and RECIPIENT as for live.mjs, which should have succeeded before. The person has agreed to it, has an iPhone with
 * iOS 18 or later at hand, and can be asked what it shows: Apple confirms that it took a reaction or an edit, not that a
 * device shows it. Nothing here needs a Mac's Messages, a helper inside it, or System Integrity Protection turned off.
 *
 * Prints one line of JSON per step, without what was said or by whom: keep that as the evidence. `saidBy` marks what a
 * person saw; the rest is what this host was told.
 */
import { live } from "./support.mjs";

await live("host.mjs", async ({ recipient, ask, tell, step, client, account, connected, bridge, next, answer }) => {
  const word = Math.random().toString(36).slice(2, 7);
  const call = (name, input, key) => client().call(`imessage.messages.${name}`, { account: "support", ...input }, { idempotencyKey: `live-${word}-${key}` });
  const event = (name, more = () => true) => (e) => e.event.name === `imessage.message.${name}` && more(e.payload.data);
  const yes = async (question) => (await ask(`${question} Type yes or no.`)) === "yes";
  const seenBy = async (name, question, facts) => step(name, { ok: await yes(question), saidBy: "the person", ...facts });

  step("2. what this account offers", (await account()).interactions);
  const first = await call("send", { to: [recipient], text: `AppPort test ${word}. Please answer with anything.` }, "first");
  const conversation = first.conversation.id;
  tell("Please ask them to answer (5 minutes).");
  const { payload: { data: said } } = await next("the answer", answer([]), 5);
  step("3. a message and an answer to it", { message: said.id });
  // They may write from another address than the one that was written to.
  const theirs = { conversation: said.conversation.id, message: said.id };

  const heart = await call("react", { ...theirs, reaction: "love" }, "heart");
  await seenBy("4. a heart on their message, accepted by Apple and seen", "Is there a heart on the message they have just written?", { id: heart.id });
  await call("react", { ...theirs, reaction: "love", remove: true }, "no-heart");
  await seenBy("5. the heart taken away, accepted by Apple and seen", "Is the heart gone?");
  const party = await call("react", { ...theirs, reaction: "emoji", emoji: "🎉" }, "emoji").catch((e) => e);
  if (party instanceof Error) step("6. any emoji as a reaction", { ok: party.code === "imessage.REACTION_NOT_SUPPORTED", refused: party.code });
  else await seenBy("6. any emoji as a reaction, accepted by Apple and seen", "Is there a party popper on that message, as a reaction?", { id: party.id });

  const reply = await call("reply", { ...theirs, text: `This answers that message (${word}).` }, "reply");
  await seenBy("7. a reply, accepted by Apple and seen as one", "Did a message come that is shown as an answer to theirs, not by itself?", { message: reply.id });
  const edited = await call("edit", { conversation: reply.conversation.id, message: reply.id, text: `This was edited (${word}).` }, "edit");
  await seenBy("8. an edit, accepted by Apple and seen", 'Does that same message say "This was edited" now, and is it marked as edited? No if another message came instead.', { id: edited.id });
  const slip = await call("send", { conversation, text: `This goes again at once (${word}).` }, "slip");
  const unsent = await call("unsend", { conversation, message: slip.id }, "unsend");
  await seenBy("9. a message taken back, accepted by Apple and gone", 'Is there no message "This goes again at once" to be read any more?', { id: unsent.id });
  const refused = await call("edit", { ...theirs, text: "no" }, "not-mine").catch((e) => e);
  step("10. someone else's message is not changed", { ok: refused.code === "imessage.NOT_OWN_MESSAGE", refused: refused.code });

  tell(`Please ask them, one after the other (5 minutes each): hold "This was edited" and choose a heart, ...`);
  const reacted = await next("their reaction", event("reaction", (d) => d.message === reply.id && d.added), 5);
  step("11. a reaction made on an iPhone", { event: reacted.eventId, reaction: reacted.payload.data.reaction });
  tell("... then to take that heart away again, ...");
  const away = await next("it to go", event("reaction", (d) => d.message === reply.id && !d.added), 5);
  step("12. a reaction taken away on an iPhone", { event: away.eventId, same: away.payload.data.reaction === reacted.payload.data.reaction });
  tell("... then to write one more message and edit it, ...");
  const change = await next("their edit", event("edited"), 5);
  step("13. an edit made on an iPhone", { event: change.eventId, message: change.payload.data.message, known: change.payload.data.sentAt !== undefined, text: change.payload.data.text !== undefined, part: change.payload.data.part !== undefined });
  tell("... and to take that message back within two minutes of writing it.");
  const back = await next("it to be taken back", event("unsent"), 5);
  step("14. a message taken back on an iPhone", { event: back.eventId, same: back.payload.data.message === change.payload.data.message, whole: back.payload.data.whole });

  await bridge.kill();
  await ask('The bridge is stopped. Ask them to put a heart on "This was edited" once more, and press Enter when they have.');
  bridge.start();
  await connected();
  const missed = await next("the reaction", event("reaction", (d) => d.message === reply.id && d.added && d.id !== reacted.payload.data.id), 5);
  step("15. a reaction made while the bridge was stopped", { event: missed.eventId });
  step("16. ordinary messages go on", { message: (await call("send", { conversation, text: `That was all, thank you (${word}).` }, "last")).id });
}, { as: "correspondent" });
