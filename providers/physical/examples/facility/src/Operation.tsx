import { useAction, useMutation, useQueryState } from "@feltdb/feltkit/react";
import { Breadcrumbs, Button, DataTable, ErrorPanel, Loading, MetadataList, PageHeader, TextField } from "@stack-ui/react";
import { useState } from "react";
import { api } from "../feltkit/_generated/api";
import { OperationStatus, Section, says, shown, useDoing, when, who, words } from "./shared";

export function Waiting() {
  const { data, isLoading, error } = useQueryState(api.facility.waiting, {});
  return (
    <div className="facility-page">
      <PageHeader title="Waiting for approval" description="Nothing here has been sent to any equipment." />
      <DataTable label="Requests" loading={isLoading} error={error ? { message: error.message } : null} emptyTitle="Nothing waits"
        columns={[{ id: "what", header: "What" }, { id: "on", header: "Equipment" }, { id: "why", header: "Why" }, { id: "who", header: "Asked by" }, { id: "until", header: "Until" }]}
        rows={(data ?? []).map((o) => ({ key: o.id, cells: { what: <a data-in href={`/o/${o.id}`}>{words(o.capability)} {Object.values(o.input).map((v) => shown(v)).join(", ")}</a>, on: o.resource, why: o.reason, who: who(o.requestedBy, o.onBehalfOf), until: when(o.expiresAt) } }))} />
    </div>
  );
}

const STEPS: Record<string, string> = {
  requested: "Asked for", validated: "Checked against the device's schema", authorized: "Approved", dispatched: "Sent", sent: "Handed over", acknowledged: "Acknowledged by the device", executed: "The device reports it done",
  verified: "Verified by observation", not_achieved: "Did not take effect", unknown: "Outcome unknown", refused: "Not permitted", failed: "Not done", rejected: "Declined", expired: "Expired without approval", superseded: "Something else was asked since",
};

/** Everything that says how one operation came about and what came of it, each as its own record. */
export function OperationPage({ id, operator }: { id: string; operator: boolean }) {
  const { data, isLoading, error } = useQueryState(api.operations.read, { operation: id });
  const approve = useAction(api.operations.approve).run, reject = useMutation(api.operations.reject), doing = useDoing();
  const [comment, setComment] = useState("");
  if (error) return <ErrorPanel message={error.message} />;
  if (isLoading || !data) return <Loading what="this operation" />;
  const { operation: o, steps, evidence, verifiedBy } = data;
  const despite = doing.problem?.details?.unknown;
  const seen = (e: (typeof evidence)[number]) => `${words(e.type)}: ${says(e)}, at ${when(e.at)}, from ${[e.provenance.protocol, e.provenance.source].filter(Boolean).join(" ")}`;
  return (
    <div className="facility-page">
      <Breadcrumbs items={[{ label: "Facility", href: "/" }, { label: o.resource, href: `/a/${o.asset}` }, { label: words(o.capability) }]} />
      <PageHeader eyebrow={o.resource} title={`${words(o.capability)}: ${Object.entries(o.input).map(([n, v]) => `${words(n).toLowerCase()} ${shown(v)}`).join(", ")}`} description={o.reason} status={<OperationStatus status={o.status} />} />
      {o.detail && <p className="facility-quiet">{o.detail}</p>}
      {o.status === "pending_approval" && operator && (
        <Section title="Approve this?" about={o.requestedBy === "component:eve" ? "EVE asked for this. The reason above is its interpretation; the observations it rests on are below." : undefined}>
          <TextField id="comment" label="Comment" hint="Needed to decline." value={comment} onChange={setComment} />
          <div className="facility-row">
            <Button label={despite ? "Send it, knowing that" : "Approve and send"} variant={despite ? "danger" : "primary"} busy={doing.busy} onClick={() => void doing.run(() => approve({ operation: id, ...(comment ? { comment } : {}), ...(despite ? { despite } : {}) }))} />
            <Button label="Decline" variant="secondary" disabled={doing.busy || comment.length < 3} onClick={() => void doing.run(() => reject({ operation: id, why: comment }))} />
          </div>
        </Section>
      )}
      {doing.shown}
      <Section title="What happened"><DataTable label="Steps" columns={[{ id: "at", header: "When" }, { id: "step", header: "Step" }, { id: "by", header: "By" }, { id: "detail", header: "Detail" }]} rows={steps.map((s) => ({ key: s.id, cells: { at: when(s.at), step: STEPS[s.step] ?? words(s.step), by: who(s.by, o.onBehalfOf), detail: s.detail } }))} /></Section>
      <div className="facility-columns">
        <Section title="Evidence">{evidence.length ? <ul className="facility-list">{evidence.map((e) => <li key={e.id}>{seen(e)}</li>)}</ul> : <p>No observation was named.</p>}</Section>
        <Section title="Verification"><p>{verifiedBy ? seen(verifiedBy) : o.expect ? "No observation shows it yet." : "The device reports nothing that would show it."}</p></Section>
        <Section title="Records elsewhere"><MetadataList items={[{ label: "The plant's invocation", value: o.invocation, mono: true }, { label: "Its authority's decision", value: (o.receipt as { decisionId?: string } | undefined)?.decisionId, mono: true }, { label: "Org EVE's invocation", value: o.via, mono: true }, { label: "For, at Org EVE", value: o.onBehalfOf, mono: true }]} /></Section>
      </div>
    </div>
  );
}
