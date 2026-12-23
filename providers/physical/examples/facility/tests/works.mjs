/** A facility on record, and short words for what the tests ask of it. */
import { eventually } from "./app.mjs";

const at = (name) => ({ name });
/** What a person or service of the application can do, by name: `olga.do("operations:perform", {...})`. */
export const speak = (client) => ({
  client,
  ask: (name, args = {}) => client.query(at(name), args),
  tell: (name, args = {}) => client.mutation(at(name), args),
  do: (name, args = {}) => client.action(at(name), args),
});

export async function works(app, resource = "pump-1", who = {}) {
  const as = async (user) => speak(who[user] ? await who[user]() : await app.as(user));
  const w = { app, observer: await as("observer"), tariq: await as("tariq"), olga: await as("olga") };
  await w.observer.tell("observe:start");
  await eventually(async () => (await w.tariq.ask("facility:overview")).unassigned.some((r) => r.resource === resource), () => `the plant's resources\n${app.output.slice(-1500)}`);
  w.facility = await w.tariq.tell("assets:register", { name: "Waterworks", kind: "facility" });
  w.room = await w.tariq.tell("assets:register", { name: "Plant room", kind: "room", in: w.facility });
  w.pump = await w.tariq.tell("assets:register", { name: "Feed pump", kind: "equipment", in: w.room });
  await w.tariq.tell("assets:connect", { asset: w.pump, resource });
  let n = 0;
  w.setSpeed = (rpm, more = {}) => w.olga.do("operations:perform", { key: `press-${Date.now()}-${n++}`, asset: w.pump, capability: "setSpeed", input: { rpm }, reason: "as the test wants", ...more });
  w.read = (operation) => w.olga.ask("operations:read", { operation });
  w.observed = async (asset = w.pump) => (await w.tariq.ask("facility:detail", { asset })).observed;
  w.history = (more = {}) => w.tariq.ask("facility:history", { asset: w.pump, limit: 200, ...more });
  w.until = (status, operation, ms) => { let last; return eventually(async () => { last = await w.read(operation); return last.operation.status === status && last; }, () => `${status}; it is ${JSON.stringify(last?.operation)}`, ms); };
  w.reads = (rpm, standing = "current") => { let last; return eventually(async () => { last = await w.observed(); return last.standing === standing && last.readings.rpm?.value === rpm && last; }, () => `${rpm} rpm, ${standing}; it is ${JSON.stringify(last)}`); };
  return w;
}
/** Quick enough for a test: what a facility waits half a minute for, this waits seconds for. */
export const QUICK = { FACILITY_VERIFY_SECONDS: "4", FACILITY_SILENT_SECONDS: "5", FACILITY_STALE_SECONDS: "30" };
export const refusal = (code) => (error) => error.code === code;
