import { useCallback, useEffect, useState, type FormEvent } from "react";
import { useAction, useMutation, useQueryState, useSession } from "@feltdb/feltkit/react";
import type { ResultOf } from "@feltdb/feltkit/client";
import QRCode from "qrcode";
import { api } from "../feltkit/_generated/api";

export function App() {
  const { session, signInAsDevUser, signOut } = useSession();
  const principal = session?.principal;
  // A label opens /t/<token>. The address says which asset; the signed-in person decides what is shown.
  const scanned = location.pathname.startsWith("/t/") ? location.href : null;
  return (
    <main>
      <header>
        <a href="/">Facility</a>
        <label>Signed in as
          <select value={principal?.id ?? ""} onChange={(e) => void (e.target.value ? signInAsDevUser(e.target.value) : signOut())}>
            <option value="">nobody</option>
            {session?.devUsers?.map((u) => <option key={u.id} value={u.id}>{u.name ?? u.id}</option>)}
          </select>
        </label>
      </header>
      {!principal ? <p>Sign in to see {scanned ? "what this label is on" : "the facility"}.</p> : scanned ? <Scanned scanned={scanned} roles={principal.roles} /> : <Assets roles={principal.roles} />}
    </main>
  );
}

function Scanned({ scanned, roles }: { scanned: string; roles: readonly string[] }) {
  const { data, isLoading } = useQueryState(api.assets.scan, { scanned });
  if (isLoading) return <p>Looking…</p>;
  if (!data) return <><h1>Unknown label</h1><p>It is not on any asset here.</p></>;
  const { asset, space, history } = data;
  return (
    <>
      <h1>{asset.name}</h1>
      <p className="quiet">{space ? `In ${space}` : "No location recorded"}{asset.note ? ` · ${asset.note}` : ""}</p>
      {asset.resource && !roles.includes("visitor") && <Equipment resource={asset.resource} operator={roles.includes("operator")} />}
      {history && <Maintenance asset={asset.id} history={history} />}
    </>
  );
}

function Maintenance({ asset, history }: { asset: string; history: NonNullable<NonNullable<ResultOf<typeof api.assets.scan>>["history"]> }) {
  const request = useMutation(api.maintenance.request);
  const finish = useMutation(api.maintenance.finish);
  const [title, setTitle] = useState("");
  const submit = (e: FormEvent) => { e.preventDefault(); void request({ asset, title }).then(() => setTitle("")); };
  return (
    <section>
      <h2>Maintenance</h2>
      {history.length ? <ul>{history.map((m) => <li key={m.id}><span>{m.title}<br /><small className="quiet">{m.requestedBy}, {new Date(m.requestedAt).toLocaleString()}</small></span>{m.status === "open" ? <button onClick={() => void finish({ id: m.id })}>Mark done</button> : <span className="good">Done by {m.doneBy}</span>}</li>)}</ul> : <p>Nothing recorded yet.</p>}
      <h2>Report a problem</h2>
      <form onSubmit={submit}><label>What is wrong?<input value={title} minLength={3} required onChange={(e) => setTitle(e.target.value)} /></label><button>Send request</button></form>
    </section>
  );
}

function Equipment({ resource, operator }: { resource: string; operator: boolean }) {
  const look = useAction(api.equipment.look).run;
  const operate = useAction(api.equipment.operate);
  const activity = useQueryState(api.equipment.activity, { resource });
  const [seen, setSeen] = useState<ResultOf<typeof api.equipment.look> | null>(null);
  const [rpm, setRpm] = useState("");
  const [said, setSaid] = useState<{ ok: boolean; text: string } | null>(null);
  const refresh = useCallback(() => void look({ resource }).then((r) => r && setSeen(r)).catch(() => setSeen(null)), [look, resource]);
  useEffect(() => { refresh(); const timer = setInterval(refresh, 2000); return () => clearInterval(timer); }, [refresh]);
  if (!seen) return null;
  const { state } = seen;
  const here = state.availability === "connected";
  const submit = async (e: FormEvent) => {
    e.preventDefault();
    const result = await operate.run({ resource, capability: "setSpeed", input: { rpm: Number(rpm) } }).catch((error: Error) => ({ status: "refused", reason: error.message }));
    setSaid(result?.status === "completed" ? { ok: true, text: `The pump reports ${rpm} rpm.` } : { ok: false, text: result?.status === "unknown" ? "The pump did not answer. It may have changed speed: check before trying again." : result && "reason" in result && result.reason ? result.reason : `The pump says: ${result?.status}.` });
    refresh();
  };
  return (
    <section>
      <h2>Now <span className={here ? "good" : "bad"}>· {state.availability}</span></h2>
      <dl>{Object.entries(state.properties).map(([name, r]) => <div key={name}><dt>{name === "rpm" ? "Speed" : name === "bearingC" ? "Bearing" : name}</dt><dd>{typeof r.value === "number" ? Math.round(r.value * 10) / 10 : String(r.value)} {r.unit}</dd><small className="quiet">{new Date(r.at).toLocaleTimeString()}</small></div>)}</dl>
      {operator && <form onSubmit={(e) => void submit(e)}><label>New speed (rpm)<input type="number" min={0} max={3000} required value={rpm} onChange={(e) => setRpm(e.target.value)} /></label><button disabled={!here || operate.running}>{operate.running ? "Waiting for the pump…" : "Set speed"}</button></form>}
      {said && <p role="status" className={said.ok ? "good" : "bad"}>{said.text}</p>}
      {activity.data && activity.data.events.some((e) => e.type === "alarm.raised") && <><h2>Alarms</h2><ul>{activity.data.events.filter((e) => e.type === "alarm.raised").map((e) => <li key={e.id}><span>{String(e.data.code)}</span><span className="quiet">{new Date(e.at).toLocaleString()}</span></li>)}</ul></>}
    </section>
  );
}

function Assets({ roles }: { roles: readonly string[] }) {
  const { data } = useQueryState(api.assets.list);
  const print = useMutation(api.assets.printLabel);
  const [label, setLabel] = useState<{ name: string; url: string; image: string } | null>(null);
  const show = async (asset: { id: string; name: string }) => {
    const url = `${location.origin}/t/${await print({ asset: asset.id })}`;
    setLabel({ name: asset.name, url, image: await QRCode.toDataURL(url, { width: 240, margin: 2 }) });
  };
  return (
    <>
      <h1>Assets</h1>
      {data?.length ? <ul>{data.map((a) => <li key={a.id}><span>{a.name}<br /><small className="quiet">{a.kind}{a.resource ? " · connected" : ""}</small></span>{roles.includes("technician") && <button onClick={() => void show(a)}>New label</button>}</li>)}</ul> : <p>No assets yet.</p>}
      {roles.includes("technician") && <Register spaces={(data ?? []).filter((a) => a.kind === "space")} />}
      {label && <section aria-label="Label"><h2>Label for {label.name}</h2><img src={label.image} alt={`QR code for ${label.name}`} width={240} height={240} /><p><a href={label.url}>{label.url}</a></p></section>}
    </>
  );
}

function Register({ spaces }: { spaces: Array<{ id: string; name: string }> }) {
  const register = useMutation(api.assets.register);
  const connected = useAction(api.equipment.connected).run;
  const [resources, setResources] = useState<Array<{ id: string; name: string; type: string }>>([]);
  useEffect(() => { void connected({}).then((r) => setResources(r ?? [])).catch(() => {}); }, [connected]);
  const submit = (e: FormEvent<HTMLFormElement>) => {
    e.preventDefault();
    const form = e.currentTarget;
    const f = Object.fromEntries(new FormData(form)) as Record<string, string>;
    void register({ name: f.name!, kind: f.kind as "object", ...(f.in ? { in: f.in } : {}), ...(f.resource ? { resource: f.resource } : {}) }).then(() => form.reset());
  };
  return (
    <section>
      <h2>Register an asset</h2>
      <form onSubmit={submit}>
        <label>Name<input name="name" required /></label>
        <label>Kind<select name="kind"><option value="equipment">Equipment</option><option value="space">Space</option><option value="object">Object</option></select></label>
        <label>In<select name="in"><option value="">nowhere</option>{spaces.map((x) => <option key={x.id} value={x.id}>{x.name}</option>)}</select></label>
        <label>Connected as<select name="resource"><option value="">not connected</option>{resources.map((r) => <option key={r.id} value={r.id}>{r.name}</option>)}</select></label>
        <button>Register</button>
      </form>
    </section>
  );
}
