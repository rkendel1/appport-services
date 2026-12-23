/** A real Mosquitto broker, with accounts and access rules like a plant's: the provider and each device have their own. */
import { spawn, spawnSync, type ChildProcess } from "node:child_process";
import { mkdtempSync, readFileSync, rmSync, writeFileSync } from "node:fs";
import { createServer } from "node:net";
import { tmpdir } from "node:os";
import { join } from "node:path";

export const PROVIDER_CREDENTIAL = "appport:pw-provider-7391";
export const DEVICE_CREDENTIAL = "pump:pw-device-5520";

const ACL = `
user appport
topic read plant/#
topic write plant/pump-1/commands
topic write plant/pump-2/commands
topic write plant/pump-9/commands
topic write plant/sign-1/text
topic read announce/#
user pump
topic readwrite plant/#
topic readwrite announce/#
`;

export async function freePort(): Promise<number> {
  const server = createServer();
  await new Promise<void>((resolve) => server.listen(0, "127.0.0.1", resolve));
  const { port } = server.address() as { port: number };
  await new Promise((resolve) => server.close(resolve));
  return port;
}

export class Broker {
  readonly dir = mkdtempSync(join(tmpdir(), "physical-broker-"));
  #process: ChildProcess | null = null;
  private constructor(readonly port: number, readonly tlsPort: number) {}

  static async start(options: { tls?: boolean } = {}): Promise<Broker> {
    const broker = new Broker(await freePort(), options.tls ? await freePort() : 0);
    const { dir } = broker;
    for (const [i, credential] of [PROVIDER_CREDENTIAL, DEVICE_CREDENTIAL].entries()) {
      const [user, password] = credential.split(":") as [string, string];
      run("mosquitto_passwd", ["-b", ...(i ? [] : ["-c"]), join(dir, "passwords"), user, password]);
    }
    writeFileSync(join(dir, "acl"), ACL);
    if (options.tls) run("openssl", ["req", "-x509", "-newkey", "ec", "-pkeyopt", "ec_paramgen_curve:prime256v1", "-nodes", "-days", "2", "-subj", "/CN=localhost", "-addext", "subjectAltName=DNS:localhost", "-keyout", join(dir, "key.pem"), "-out", join(dir, "cert.pem")]);
    writeFileSync(join(dir, "mosquitto.conf"), [
      ...(process.getuid?.() === 0 ? ["user root"] : []),
      `listener ${broker.port} 127.0.0.1`, "allow_anonymous false", `password_file ${join(dir, "passwords")}`, `acl_file ${join(dir, "acl")}`,
      "persistence true", `persistence_location ${dir}/`, "autosave_on_changes true", "autosave_interval 1",
      ...(options.tls ? [`listener ${broker.tlsPort} 127.0.0.1`, `certfile ${join(dir, "cert.pem")}`, `keyfile ${join(dir, "key.pem")}`] : [])
    ].join("\n") + "\n");
    await broker.up();
    return broker;
  }

  get ca(): string { return readFileSync(join(this.dir, "cert.pem"), "utf8"); }

  async up(): Promise<void> {
    const child = spawn("mosquitto", ["-c", join(this.dir, "mosquitto.conf"), "-v"], { stdio: ["ignore", "ignore", "pipe"] });
    this.#process = child;
    await new Promise<void>((resolve, reject) => {
      let said = "";
      child.once("error", () => reject(new Error("these tests need the mosquitto broker: apt-get install mosquitto")));
      child.once("exit", (code) => reject(new Error(`mosquitto exited (${code}): ${said}`)));
      child.stderr!.on("data", (chunk) => { said = (said + chunk).slice(-4000); if (said.includes(" running")) resolve(); });
    });
  }

  async down(): Promise<void> {
    const child = this.#process;
    if (!child || child.exitCode !== null) return;
    this.#process = null;
    child.removeAllListeners("exit");
    await new Promise<void>((resolve) => { child.once("exit", () => resolve()); child.kill("SIGTERM"); });
  }

  async stop(): Promise<void> { await this.down(); rmSync(this.dir, { recursive: true, force: true }); }
}

function run(command: string, args: string[]): void {
  const done = spawnSync(command, args, { encoding: "utf8" });
  if (done.error || done.status !== 0) throw new Error(`${command} failed: ${done.error?.message ?? done.stderr}`);
}
