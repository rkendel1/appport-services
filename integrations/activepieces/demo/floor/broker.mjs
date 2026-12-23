/** Mosquitto for the floor: the host and the station each have an account, and each may use only its own topics. */
import { spawn, spawnSync } from "node:child_process";
import { randomBytes } from "node:crypto";
import { existsSync, mkdirSync, readFileSync, writeFileSync } from "node:fs";
import { createConnection } from "node:net";
import { join } from "node:path";

const ACL = `
user floor
topic read floor/#
topic write floor/station-1/commands
user station
topic write floor/station-1/state
topic write floor/station-1/status
topic write floor/station-1/arrived
topic write floor/station-1/confirmed
topic write floor/station-1/override
topic write floor/station-1/replies
topic read floor/station-1/commands
`;

/** `bind` is 127.0.0.1 for the simulator. For a real station it is this machine's address on a network you trust: this listener has no TLS. */
export async function startBroker({ dir, port = 1883, bind = "127.0.0.1" }) {
  mkdirSync(dir, { recursive: true, mode: 0o700 });
  const file = (name) => join(dir, name);
  if (!existsSync(file("logins.json"))) writeFileSync(file("logins.json"), JSON.stringify({ floor: randomBytes(18).toString("base64url"), station: randomBytes(18).toString("base64url") }), { mode: 0o600 });
  const logins = JSON.parse(readFileSync(file("logins.json"), "utf8"));
  Object.entries(logins).forEach(([user, password], i) => {
    const made = spawnSync("mosquitto_passwd", ["-b", ...(i ? [] : ["-c"]), file("passwords"), user, password], { encoding: "utf8" });
    if (made.status !== 0) throw new Error(`mosquitto_passwd: ${made.error?.message ?? made.stderr}`);
  });
  writeFileSync(file("acl"), ACL, { mode: 0o600 });
  writeFileSync(file("mosquitto.conf"), [
    ...(process.getuid?.() === 0 ? ["user root"] : []),
    `listener ${port} ${bind}`, "allow_anonymous false", `password_file ${file("passwords")}`, `acl_file ${file("acl")}`,
    "persistence true", `persistence_location ${dir}/`, "autosave_interval 30",
  ].join("\n") + "\n");
  const child = spawn("mosquitto", ["-c", file("mosquitto.conf")], { stdio: "ignore" });
  const failed = new Promise((_, reject) => child.once("exit", (code) => reject(new Error(`mosquitto stopped (${code})`))));
  failed.catch(() => undefined);
  await Promise.race([failed, listening(port, bind)]);
  return { url: `mqtt://${bind}:${port}`, logins: { floor: `floor:${logins.floor}`, station: `station:${logins.station}` }, close: () => new Promise((done) => { child.once("exit", done); child.kill(); }) };
}

async function listening(port, host) {
  for (let i = 0; i < 100; i++) {
    const up = await new Promise((resolve) => { const socket = createConnection({ port, host }, () => { socket.destroy(); resolve(true); }); socket.on("error", () => resolve(false)); });
    if (up) return;
    await new Promise((r) => setTimeout(r, 50));
  }
  throw new Error("mosquitto did not start listening");
}
