import { useEffect, useState } from "react";
import { useAction, useMutation, useQueryState } from "@feltdb/feltkit/react";
import { Breadcrumbs, Button, DataTable, EmptyState, ErrorPanel, Form, Loading, MetadataList, PageHeader, StatusIndicator, TabPanel, Tabs, TextField } from "@stack-ui/react";
import QRCode from "qrcode";
import { api } from "../feltkit/_generated/api";
import { Connection, OperationStatus, Section, Standing, WantedOutcome, says, shown, useDoing, when, who, words, type Detail } from "./shared";

export function Asset({ id, operator }: { id: string; operator: boolean }) {
  const { data, isLoading, error } = useQueryState(api.facility.detail, { asset: id });
  const [tab, setTab] = useState("now");
  if (error) return <ErrorPanel message={error.message} />;
  if (isLoading || !data) return <Loading what="this" />;
  const { asset, place, observed, servicedBy } = data;
  return (
    <div className="facility-page">
      <Breadcrumbs items={[{ label: "Facility", href: "/" }, ...place.map((p) => ({ label: p.name })), { label: asset.name }]} />
      <PageHeader eyebrow={words(asset.kind)} title={asset.name} description={asset.note} status={asset.lifecycle === "in_service" ? <Connection observed={observed} /> : <StatusIndicator tone="neutral" label={words(asset.lifecycle)} />} />
      <Tabs label={asset.name} idPrefix="asset" panelId="asset-panel" active={tab} onSelect={setTab} tabs={[{ id: "now", label: "Now" }, { id: "history", label: "Event history" }, { id: "identity", label: "Identity" }]} />
      <TabPanel id="asset-panel" idPrefix="asset" active={tab}>
        <div className="facility-page">{tab === "now" ? <Now data={data} operator={operator} /> : tab === "history" ? <History asset={id} /> : <Identity data={data} servicedBy={servicedBy?.name} />}</div>
      </TabPanel>
    </div>
  );
}

function Now({ data, operator }: { data: Detail; operator: boolean }) {
  const { observed, desired, issues, interpretations, operations } = data;
  return (
    <>
      <div className="facility-columns">
        <Section title="Observed" about={observed?.why ?? "What the device was reported to say."}>
          {observed ? <><Standing observed={observed} /><MetadataList items={Object.entries(observed.readings).map(([n, r]) => ({ label: words(n), value: shown(r.value, r.unit), hint: `at ${when(r.at)}` }))} /></> : <p>It is not connected, so nothing is observed of it.</p>}
        </Section>
        <Section title="Desired" about="What was asked of it, and whether that was observed since.">
          {desired.length ? <ul className="facility-list">{desired.map((d) => <li key={d.property}><span>{words(d.property)}: {shown(d.value)}</span><WantedOutcome outcome={d.outcome} /><a data-in href={`/o/${d.operation}`}>Set by {d.setBy}, {when(d.setAt)}</a></li>)}</ul> : <p>Nothing.</p>}
        </Section>
        <Section title="EVE's assessment" about="An interpretation of the observations it names. It is not itself an observation.">
          {interpretations.length ? <ul className="facility-list">{interpretations.slice(0, 5).map((i) => <li key={i.id}><strong>{words(i.kind)}</strong><span>{i.summary}</span><span className="facility-quiet">{who(i.by, i.onBehalfOf)}, {when(i.at)}, from {i.evidence.length} observation{i.evidence.length === 1 ? "" : "s"}</span></li>)}</ul> : <p>Nothing yet.</p>}
        </Section>
      </div>
      <Issues issues={issues} />
      {data.capabilities.filter((c) => c.effect === "actuation").map((c) => <Operate key={c.name} asset={data.asset.id} capability={c} operator={operator} />)}
      <Section title="Operations">
        <DataTable label="Operations" emptyTitle="Nothing was asked of it" columns={[{ id: "what", header: "What" }, { id: "status", header: "Status" }, { id: "asked", header: "Asked by" }, { id: "agreed", header: "Approved by" }]}
          rows={operations.map((o) => ({ key: o.id, cells: { what: <a data-in href={`/o/${o.id}`}>{words(o.capability)} {Object.values(o.input).map((v) => shown(v)).join(", ")}</a>, status: <OperationStatus status={o.status} />, asked: `${who(o.requestedBy, o.onBehalfOf)}, ${when(o.requestedAt)}`, agreed: o.authorizedBy } }))} />
      </Section>
      <Maintenance data={data} />
    </>
  );
}

function Issues({ issues }: { issues: Detail["issues"] }) {
  const close = useMutation(api.maintenance.closeIssue), doing = useDoing();
  const open = issues.filter((i) => i.open);
  if (!open.length) return null;
  return (
    <Section title="Open issues">
      <ul className="facility-list">{open.map((i) => <li key={i.id}><StatusIndicator tone="critical" label={i.summary} /><span className="facility-quiet">Since {when(i.openedAt)}, opened by {i.openedBy === "facility" ? "a rule of this facility" : i.openedBy}</span>
        <Form layout="inline" submitLabel="Close issue" submitVariant="secondary" busy={doing.busy} onSubmit={(e) => { const why = String(new FormData(e.target as HTMLFormElement).get("why")); void doing.run(() => close({ id: i.id, why })); }}><TextField id={`why-${i.id}`} name="why" label="What was found" required minlength={3} /></Form></li>)}</ul>
      {doing.shown}
    </Section>
  );
}

/** One operation the device offers, as its own schema describes it. An operator has it done; anyone else asks for it. */
function Operate({ asset, capability, operator }: { asset: string; capability: Detail["capabilities"][number]; operator: boolean }) {
  const request = useMutation(api.operations.request), perform = useAction(api.operations.perform).run, doing = useDoing();
  // One key per thing asked, so pressing twice asks once.
  const fresh = () => Array.from(crypto.getRandomValues(new Uint8Array(12)), (b) => b.toString(16).padStart(2, "0")).join("");
  const [key, setKey] = useState(fresh), [despite, setDespite] = useState<string>();
  const fields = Object.entries((capability.input as { properties?: Record<string, { type?: string; minimum?: number; maximum?: number }> }).properties ?? {});
  const submit = (form: HTMLFormElement) => doing.run(async () => {
    const said = new FormData(form);
    const input = Object.fromEntries(fields.map(([n, f]) => [n, f.type === "string" ? String(said.get(n)) : f.type === "boolean" ? said.get(n) === "true" : Number(said.get(n))]));
    const ask = { key, asset, capability: capability.name, input, reason: String(said.get("reason")) };
    try { await (operator ? perform({ ...ask, ...(despite ? { despite } : {}) }) : request(ask)); form.reset(); setDespite(undefined); }
    catch (error) { setDespite((error as { details?: { unknown?: string } }).details?.unknown); throw error; }
    finally { setKey(fresh()); }
  });
  return (
    <Section title={words(capability.name)} about={`${capability.description.replace(/\.?$/, ".")} ${operator ? "It is sent as soon as you ask." : "An operator approves it before it is sent."}`}>
      <Form busy={doing.busy} submitLabel={despite ? "Send it, knowing that" : operator ? "Send" : "Ask for it"} submitVariant={despite ? "danger" : "primary"} onSubmit={(e) => void submit(e.target as HTMLFormElement)}>
        {fields.map(([n, f]) => <TextField key={n} id={`${capability.name}-${n}`} name={n} label={words(n)} required {...(f.type === "string" || f.type === "boolean" ? {} : { type: "number" as const, step: f.type === "integer" ? 1 : "any" })} {...(f.minimum !== undefined ? { min: f.minimum } : {})} {...(f.maximum !== undefined ? { max: f.maximum } : {})} />)}
        <TextField id={`${capability.name}-reason`} name="reason" label="Why" required minlength={3} />
      </Form>
      {doing.shown}
      {despite && <p><a data-in href={`/o/${despite}`}>The operation whose outcome is unknown</a></p>}
    </Section>
  );
}

function Maintenance({ data }: { data: Detail }) {
  const request = useMutation(api.maintenance.request), finish = useMutation(api.maintenance.finish), doing = useDoing();
  return (
    <Section title="Maintenance">
      {data.maintenance.length ? <ul className="facility-list">{data.maintenance.map((m) => <li key={m.id}><strong>{m.title}</strong>{m.detail && <span>{m.detail}</span>}<span className="facility-quiet">Asked for by {who(m.requestedBy, m.onBehalfOf)}, {when(m.requestedAt)}</span>
        {m.status === "open" ? <Form layout="inline" submitLabel="Mark done" submitVariant="secondary" busy={doing.busy} onSubmit={(e) => { const outcome = String(new FormData(e.target as HTMLFormElement).get("outcome")); void doing.run(() => finish({ id: m.id, outcome })); }}><TextField id={`outcome-${m.id}`} name="outcome" label="What was done" required /></Form>
          : <StatusIndicator tone="positive" label={`Done by ${m.doneBy}: ${m.outcome}`} />}</li>)}</ul> : <EmptyState title="Nothing recorded" />}
      <Form layout="inline" submitLabel="Ask for maintenance" submitVariant="secondary" busy={doing.busy} onSubmit={(e) => { const form = e.target as HTMLFormElement; void doing.run(() => request({ asset: data.asset.id, title: String(new FormData(form).get("title")) })).then((ok) => ok && form.reset()); }}><TextField id="maintenance-title" name="title" label="What needs doing" required minlength={3} /></Form>
      {doing.shown}
    </Section>
  );
}

function History({ asset }: { asset: string }) {
  const { data, isLoading, error } = useQueryState(api.facility.history, { asset, limit: 100 });
  return (
    <DataTable label="What was observed, newest first" loading={isLoading} error={error ? { message: error.message } : null} emptyTitle="Nothing was observed yet"
      columns={[{ id: "at", header: "When it was so" }, { id: "type", header: "What" }, { id: "says", header: "It said" }, { id: "from", header: "From" }, { id: "received", header: "Heard" }]}
      rows={(data ?? []).map((o) => ({ key: o.id, cells: {
        at: <>{when(o.at)}{o.late && <div className="facility-quiet">Arrived after something newer</div>}</>, type: words(o.type), says: says(o),
        from: <>{[o.provenance.protocol, o.provenance.source].filter(Boolean).join(" ")}<div className="facility-quiet">{o.source === "reconciled" ? "Read again after a gap" : `Clock: ${String(o.provenance.time ?? "plant")}`}</div></>, received: when(o.receivedAt),
      } }))} />
  );
}

function Identity({ data, servicedBy }: { data: Detail; servicedBy: string | undefined }) {
  const { asset, parts, capabilities, resource } = data;
  const { data: life } = useQueryState(api.assets.life, { asset: asset.id });
  const print = useMutation(api.assets.printLabel), doing = useDoing();
  const [picture, setPicture] = useState<string>();
  const label = life?.identities.find((i) => i.kind === "label" && i.current?.startsWith("tag:"))?.key.slice(4);
  useEffect(() => { if (label) void QRCode.toDataURL(`${location.origin}/t/${label}`, { margin: 2 }).then(setPicture); else setPicture(undefined); }, [label]);
  return (
    <>
      <div className="facility-columns">
        <Section title="Label" about="It says which thing this is. It lets nobody see or do anything.">
          {picture ? <img className="facility-label" src={picture} alt={`QR code for ${asset.name}`} /> : <div><Button label="Make a label" busy={doing.busy} onClick={() => void doing.run(() => print({ asset: asset.id }))} /></div>}
          {doing.shown}
        </Section>
        <Section title="Details"><MetadataList items={[{ label: "Owner", value: asset.owner }, { label: "Serviced by", value: servicedBy }, { label: "Plant resource", value: resource, mono: true }, { label: "Asset id", value: asset.id, mono: true }]} /></Section>
        <Section title="Capabilities">{capabilities.length ? <ul className="facility-list">{capabilities.map((c) => <li key={c.name}><strong>{words(c.name)}</strong><span>{c.description}</span><span className="facility-quiet">{c.effect === "read" ? "Reads" : c.agents ? "Moves something" : "Moves something: a person approves it first"}</span></li>)}</ul> : <p>Nothing over the network.</p>}</Section>
        {parts.length > 0 && <Section title="Components"><ul className="facility-list">{parts.map((p) => <li key={p.id}><a data-in href={`/a/${p.id}`}>{p.name}</a></li>)}</ul></Section>}
      </div>
      <Section title="Labels and connections"><DataTable label="Identities" emptyTitle="Nothing" columns={[{ id: "kind", header: "Kind" }, { id: "key", header: "Known as" }, { id: "since", header: "Since" }, { id: "until", header: "Until" }]} rows={(life?.identities ?? []).map((i) => ({ key: i.id, cells: { kind: words(i.kind), key: <code>{i.key.replace(/^\w+:/, "")}</code>, since: `${when(i.since)}, ${i.by}`, until: i.until && `${when(i.until)}, ${i.endedBy}` } }))} /></Section>
      <Section title="Changes"><DataTable label="Changes" emptyTitle="Nothing" columns={[{ id: "at", header: "When" }, { id: "what", header: "What" }, { id: "from", header: "From" }, { id: "to", header: "To" }, { id: "by", header: "By" }]} rows={(life?.changes ?? []).map((c) => ({ key: c.id, cells: { at: when(c.at), what: words(c.what), from: c.from, to: c.to, by: c.by } }))} /></Section>
    </>
  );
}
