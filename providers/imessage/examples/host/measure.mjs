/**
 * What attachments cost: `node measure.mjs`, about a minute, with the bridge built in bridges/imessage/e2e. Linux only
 * (/proc). Both ends, the courier and the content store run on this machine, so the throughput is a ceiling set by the
 * encryption and the disk. It says nothing about Apple's.
 */
import { mkdtempSync, readdirSync, readFileSync, statSync } from "node:fs";
import { join } from "node:path";
import { BIN, media, rig, sleep, until } from "../../../../bridges/imessage/e2e/rig.mjs";
import { hostAt } from "./support.mjs";

const MiB = 1 << 20;
const ends = [];
const t = { after: (f) => ends.unshift(f), diagnostic() {} };
const status = (pid, field) => Math.round(Number(new RegExp(`${field}:\\s+(\\d+)`).exec(readFileSync(`/proc/${pid}/status`, "utf8"))[1]) / 1024);
const cpu = (pid) => { const f = readFileSync(`/proc/${pid}/stat`, "utf8").split(") ")[1].split(" "); return (Number(f[11]) + Number(f[12])) / 100; };
const size = (dir) => readdirSync(dir, { withFileTypes: true, recursive: true }).filter((e) => e.isFile()).reduce((n, e) => { try { return n + statSync(join(e.parentPath, e.name)).size; } catch { return n; } }, 0);
const round = (n) => Math.round(n * 10) / 10;
const print = (what, facts) => console.log(JSON.stringify({ [what]: facts }));
const percentile = (all, p) => [...all].sort((a, b) => a - b)[Math.min(all.length - 1, Math.floor(all.length * p))];
async function timed(pid, work, dir) {
  const [at, before] = [performance.now(), cpu(pid)];
  let peak = 0;
  const watch = dir && setInterval(() => (peak = Math.max(peak, size(dir))), 20);
  const value = await work();
  clearInterval(watch);
  return { value, seconds: (performance.now() - at) / 1000, cpuSeconds: round(cpu(pid) - before), ...(dir ? { peakDiskMiB: round(peak / MiB) } : {}) };
}

try {
  const r = await rig(t, "alice", "bob");
  const [alice, bob] = await Promise.all([r.bridge("alice", { attachments: true }), r.bridge("bob", { attachments: true })]);
  const pid = alice.child.pid;
  const latency = async (n) => { const all = []; for (let i = 0; i < n; i += 1) { const text = crypto.randomUUID(); const at = performance.now(); await bob.send("alice", text); while (!alice.texts().includes(text)) await sleep(2); all.push(performance.now() - at); } return all; };
  const files = join(r.accounts.alice.dir, "appport/bridge.files");
  const release = () => Promise.all(alice.attachments().map((a) => alice.call({ type: "note", id: a.id, note: null, release: true })));
  print("bridge, idle", { rssMiB: status(pid, "VmRSS") });
  const idle = await latency(20);
  print("a text to the client, no transfers", { medianMs: Math.round(percentile(idle, 0.5)), worstMs: Math.round(Math.max(...idle)) });

  for (const mib of [1, 10, 100]) {
    const up = await timed(pid, () => alice.sendFiles("bob", [media.video(mib * MiB)]));
    if (!up.value.ok) throw new Error(JSON.stringify(up.value));
    print(`bridge, ${mib} MiB out`, { MiBperSecond: round(mib / up.seconds), cpuSeconds: up.cpuSeconds, peakRssMiB: status(pid, "VmHWM") });
    const seen = alice.attachments().length;
    await bob.sendFiles("alice", [media.video(mib * MiB)]);
    await until("it", () => alice.attachments().length > seen);
    const down = await timed(pid, () => alice.fetch(alice.attachments().at(-1).id), files);
    if (!down.value.ok) throw new Error(JSON.stringify(down.value));
    print(`bridge, ${mib} MiB in`, { MiBperSecond: round(mib / down.seconds), cpuSeconds: down.cpuSeconds, peakRssMiB: status(pid, "VmHWM"), peakDiskMiB: down.peakDiskMiB });
    await release();
  }

  // Six at once: three run, three wait. And texts keep coming.
  const before = alice.attachments().length;
  await bob.sendFiles("alice", Array.from({ length: 6 }, () => media.video(40 * MiB)));
  await until("six", () => alice.attachments().length === before + 6);
  let busy = true;
  const during = [];
  const texts = (async () => { while (busy) during.push(...(await latency(1))); })();
  const six = await timed(pid, () => Promise.all(alice.attachments().slice(before).map((a) => alice.fetch(a.id))));
  busy = false;
  await texts;
  print("bridge, 6 x 40 MiB in at once", { MiBperSecond: round(240 / six.seconds), cpuSeconds: six.cpuSeconds, peakRssMiB: status(pid, "VmHWM") });
  print("a text to the client meanwhile", { texts: during.length, medianMs: Math.round(percentile(during, 0.5)), worstMs: Math.round(Math.max(...during)) });
  await release();
  alice.client.close();

  const dir = mkdtempSync(join(r.dir, "host-"));
  const host = await hostAt(dir, { support: { socket: join(r.accounts.alice.dir, "appport/bridge.sock") } }, { program: "files-host.mjs" });
  t.after(() => host.kill());
  const client = host.client("assistant");
  await until("the account", async () => (await client.call("imessage.accounts.list", {})).items[0].state === "connected");
  let { cursor } = await client.call("appport.events.read", {});
  const received = async (n) => { const found = []; while (found.length < n) { const page = await client.call("appport.events.read", { cursor }); cursor = page.cursor; found.push(...page.events.filter((e) => e.event.name === "imessage.attachment.received").map((e) => e.payload.data)); await sleep(20); } return found; };
  print("host, idle", { rssMiB: status(host.child.pid, "VmRSS") });
  for (const mib of [1, 10, 50, 100]) {
    const kept = size(join(dir, "services"));
    await bob.sendFiles("alice", [media.video(mib * MiB)]);
    const stored = await timed(host.child.pid, () => received(1));
    print(`through AppPort, ${mib} MiB in, fetched and stored`, { MiBperSecond: round(mib / stored.seconds), hostCpuSeconds: stored.cpuSeconds, hostPeakRssMiB: status(host.child.pid, "VmHWM"), storedBytesPerByte: round((size(join(dir, "services")) - kept) / (mib * MiB)) });
  }
  const put = await timed(host.child.pid, async () => (await fetch(`${host.filesUrl}?name=clip.mov`, { method: "POST", headers: { authorization: `Bearer ${host.token("assistant")}`, "content-type": "video/quicktime" }, body: media.video(50 * MiB).bytes })).json());
  print("the application's own upload of 50 MiB, before it is sent", { MiBperSecond: round(50 / put.seconds), hostPeakRssMiB: status(host.child.pid, "VmHWM") });
  const out = await timed(host.child.pid, () => client.call("imessage.messages.send", { account: "support", to: ["bob@local.test"], attachments: [{ file: put.value }] }, { idempotencyKey: "m", timeoutMs: 110_000 }));
  print("through AppPort, 50 MiB out", { MiBperSecond: round(50 / out.seconds), hostCpuSeconds: out.cpuSeconds, hostPeakRssMiB: status(host.child.pid, "VmHWM") });
} finally { for (const end of ends) await end(); }
