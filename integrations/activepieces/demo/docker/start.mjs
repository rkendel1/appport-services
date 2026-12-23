/** In the container: makes the new Activepieces ready, as a person would in its web app, and starts the demo in it. */
import { setTimeout as sleep } from "node:timers/promises";
import { fromEnvironment, startDemo } from "../start.mjs";

const PIECE = { pieceName: "@appport/piece-appport", pieceVersion: "0.1.0" };
const THEIRS = ["delay", "webhook", "approval", "mcp", "postgres", "http", "subflows"].map((name) => `@activepieces/piece-${name}`);
const settings = fromEnvironment();
const say = (message) => console.log(message);

async function until(what, seconds, check) {
  for (const end = Date.now() + seconds * 1000; ;) {
    const found = await check().catch(() => undefined);
    if (found) return found;
    if (Date.now() > end) throw new Error(`Waited ${seconds} s for ${what}`);
    await sleep(2000);
  }
}
let token = "";
async function api(method, path, body) {
  const response = await fetch(`${settings.ap.url}/api/v1${path}`, { method, headers: { ...(token ? { authorization: `Bearer ${token}` } : {}), ...(body ? { "content-type": "application/json" } : {}) }, ...(body ? { body: JSON.stringify(body) } : {}) });
  if (!response.ok) throw new Error(`${method} ${path} answered ${response.status}: ${(await response.text()).slice(0, 400)}`);
  return response.json();
}

say("Waiting for Activepieces to start");
await until("Activepieces", 240, () => api("GET", "/flags"));
const { email, password } = settings.ap;
await api("POST", "/authentication/sign-up", { email, password, firstName: "Demo", lastName: "User", trackEvents: false, newsLetter: false })
  .catch((error) => { if (!/EXISTING_USER|INVITATION/.test(error.message)) throw error; });
({ token } = await api("POST", "/authentication/sign-in", { email, password }));

say("Waiting for Activepieces to have its own pieces, which it fetches from activepieces.com");
const installed = async () => new Set((await api("GET", "/pieces?includeHidden=true")).map((piece) => piece.name));
await until(THEIRS.join(", "), 300, async () => { const names = await installed(); return THEIRS.every((name) => names.has(name)); });
if (!(await installed()).has(PIECE.pieceName)) {
  say(`Installing ${PIECE.pieceName} ${PIECE.pieceVersion} from npm`);
  // Activepieces 0.95 and before need the version; later ones take the newest without it.
  await api("POST", "/pieces", { packageType: "REGISTRY", scope: "PLATFORM", ...PIECE });
}

say("Starting the floor and publishing its flows");
const demo = await startDemo({ ...settings, dir: "/tmp/floor" });
say(`
  The board         http://localhost:4720
  Activepieces      http://localhost:4730   ${email} / ${password}
  The station is SIMULATED. No hardware is involved.
  ${settings.model ? `The assistant uses ${settings.model.name}.` : "No language model is connected: the floor goes by its rules."}
`);
for (const signal of ["SIGTERM", "SIGINT"]) process.once(signal, () => void demo.close().then(() => process.exit(0)));
