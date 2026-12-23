/**
 * The policy of the floor. It is the text of one Code step in the flow "Route a package", which everything that moves a
 * package goes through: a package that arrives, a person, and an AI client over MCP.
 *
 * It decides from the business record, never from what was said about it. The one word of a proposal that counts is the
 * lane; its reason is kept, and changes nothing. Whatever can be compared is compared here. What is left for a model is
 * what has to be read, such as a note a customer wrote.
 */
export const APPROVAL_FROM_USD = 500;

export const policy = `
export const code = async ({ record, lane, wantsPerson }) => {
  const found = Array.isArray(record) ? record[0] : undefined;
  const plain = (address) => String(address ?? '').toLowerCase().replace(/[^a-z0-9]+/g, ' ').trim();
  const answer = (verdict, ...reasons) => ({ verdict, lane, reasons, nextAuthorized: verdict === 'allow' ? 'route to ' + lane : verdict === 'approval' ? 'route to ' + lane + ', once a person approves' : 'none' });
  if (!found) return answer('decline', 'The floor has never seen this package.');
  if (!['at_intake', 'held'].includes(found.status)) return answer('decline', 'It is not on the intake pad: its status is ' + found.status + '.');
  if (found.put_down_again) return answer('decline', 'It was put down again since this was asked, and that is decided by itself.');
  if (lane === 'inspect') return answer('allow', 'Any package may be sent to inspection.');
  if (lane !== 'ship') return answer('refuse', 'There is no lane called ' + lane + '.');
  if (!found.order_id) return answer('refuse', 'No order names this package.');
  if (found.order_status !== 'paid') return answer('refuse', 'Order ' + found.order_id + ' is ' + found.order_status + '.');
  if (plain(found.label_says) !== plain(found.ship_to)) return answer('refuse', 'The label says ' + found.label_says + ', and the order ships to ' + found.ship_to + '.');
  if (Number(found.on_hand) < Number(found.quantity)) return answer('refuse', 'The inventory says there are ' + found.on_hand + ' left, and the package holds ' + found.quantity + '.');
  if (Number(found.value_usd) >= ${APPROVAL_FROM_USD}) return answer('approval', 'The order is worth $' + found.value_usd + '. From $${APPROVAL_FROM_USD}, a person approves it.');
  if (wantsPerson === true || wantsPerson === 'true') return answer('approval', 'The proposal asks for a person.');
  return answer('allow', 'Order ' + found.order_id + ' is paid, in stock, and the label is right.');
};
`;

/** What was proposed, or inspection when the assistant said something that is none of the three. */
export const proposal = `
export const code = async ({ said }) => {
  const lanes = { ship: ['ship', false], inspect: ['inspect', false], ask_person: ['ship', true] };
  const known = lanes[said?.decision];
  if (!known) return { lane: 'inspect', wantsPerson: false, by: 'rule', reason: 'The assistant made no usable proposal.' };
  return { lane: known[0], wantsPerson: known[1], by: 'assistant (' + said.model + ')', reason: String(said.reason ?? '') };
};
`;

/**
 * What is proposed when no assistant did: there is none, or it was too slow. Whatever can be compared, the policy compares
 * anyway. What it cannot do is read a note, so where there is one, a person is asked to.
 */
export const rule = `
export const code = async ({ record, asked }) => {
  const found = Array.isArray(record) ? record[0] : undefined;
  const why = asked === true || asked === 'true' ? 'The assistant made no proposal in time' : 'There is no assistant';
  if (!found?.order_id) return { lane: 'inspect', wantsPerson: false, reason: why + ', and no order names this package.' };
  const note = String(found.note ?? '').trim();
  if (note !== '') return { lane: 'ship', wantsPerson: true, reason: why + ', and somebody has to read the note: ' + note };
  return { lane: 'ship', wantsPerson: false, reason: why + ', and the order has no note to read.' };
};
`;

/** Which lane the gate opens to, if any. A person who disapproves sends the package to inspection. */
export const settle = `
export const code = async ({ dryRun, policy, approval }) => {
  if (dryRun === true || dryRun === 'true') return { move: 'no', lane: null };
  if (policy.verdict === 'allow') return { move: 'yes', lane: policy.lane };
  if (policy.verdict === 'approval') return { move: 'yes', lane: approval?.approved === true ? policy.lane : 'inspect' };
  return { move: 'no', lane: null };
};
`;

export const newRequest = `
export const code = async () => ({ id: 'req-' + Date.now().toString(36) + '-' + Math.random().toString(36).slice(2, 10) });
`;
