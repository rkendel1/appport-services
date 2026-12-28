/** A real Mosquitto broker for the proof: two accounts (the provider and the devices), no anonymous access. */
import { spawn, spawnSync } from "node:child_process";
import { mkdtempSync, rmSync, writeFileSync } from "node:fs";
import { connect, createServer } from "node:net";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { setTimeout as sleep } from "node:timers/promises";

export const PROVIDER_CREDENTIAL = "appport:provider-pw-4431";
export const DEVICE_CREDENTIAL = "device:device-pw-9902";

const freePort = () => new Promise((resolve) => { const s = createServer(); s.listen(0, "127.0.0.1", () => { const { port } = s.address(); s.close(() => resolve(port)); }); });
const accepts = (port) => new Promise((resolve) => { const s = connect(port, "127.0.0.1"); s.once("connect", () => { s.destroy(); resolve(true); }); s.once("error", () => resolve(false)); });

export async function startBroker() {
  const dir = mkdtempSync(join(tmpdir(), "cua-lab-broker-"));
  const passwords = join(dir, "passwords");
  for (const [i, credential] of [PROVIDER_CREDENTIAL, DEVICE_CREDENTIAL].entries()) {
    const [user, password] = credential.split(":");
    const r = spawnSync("mosquitto_passwd", ["-b", ...(i ? [] : ["-c"]), passwords, user, password], { encoding: "utf8" });
    if (r.status !== 0) throw new Error(`mosquitto_passwd failed: ${r.error?.message ?? r.stderr}. Install mosquitto (apt-get install mosquitto, or brew install mosquitto).`);
  }
  const port = await freePort();
  writeFileSync(join(dir, "mosquitto.conf"), [
    // As root, mosquitto would drop to its own user, which cannot read this directory.
    ...(process.getuid?.() === 0 ? ["user root"] : []),
    `listener ${port} 127.0.0.1`, "allow_anonymous false", `password_file ${passwords}`, "persistence false", ""
  ].join("\n"));
  let said = "";
  const child = spawn("mosquitto", ["-c", join(dir, "mosquitto.conf")], { stdio: ["ignore", "ignore", "pipe"] });
  child.stderr.on("data", (d) => { said += d; });
  for (const end = Date.now() + 5000; !(await accepts(port)); await sleep(50)) {
    if (Date.now() > end || child.exitCode !== null) { child.kill(); throw new Error(`mosquitto did not start: ${said.trim()}`); }
  }
  return { url: `mqtt://127.0.0.1:${port}`, close: async () => { child.kill(); rmSync(dir, { recursive: true, force: true }); } };
}
