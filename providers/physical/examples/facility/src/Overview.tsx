import { useQueryState } from "@feltdb/feltkit/react";
import { DataTable, EmptyState, ErrorPanel, Loading, PageHeader, StatusIndicator } from "@stack-ui/react";
import { api } from "../feltkit/_generated/api";
import { Connection, Section, Standing, WantedOutcome, shown, when, words } from "./shared";

export function Overview() {
  const { data, isLoading, error } = useQueryState(api.facility.overview, {});
  if (error) return <ErrorPanel message={error.message} />;
  if (isLoading || !data) return <Loading what="the facility" />;
  const byId = new Map(data.assets.map((a) => [a.asset.id, a]));
  const place = (id: string | undefined): string => { const at = id && byId.get(id); return at ? [place(at.asset.in), at.asset.name].filter(Boolean).join(", ") : ""; };
  const things = data.assets.filter((a) => !["facility", "room"].includes(a.asset.kind));
  // Each room with what is in it; what is in no room last.
  const places = [...data.assets.filter((a) => ["facility", "room"].includes(a.asset.kind) && things.some((t) => t.asset.in === a.asset.id)).map((a) => ({ id: a.asset.id, name: place(a.asset.id) })), { id: undefined, name: "Not in a room" }];
  const outside = (parent: string | undefined) => { const p = parent && byId.get(parent); return !p; };
  return (
    <div className="facility-page">
      <PageHeader title="Facility" description="What was last observed of each asset, and how far it still holds."
        status={data.plant.problem ? <StatusIndicator tone="critical" label="Not hearing from the plant" detail={data.plant.problem} /> : <StatusIndicator tone="positive" label={`Hearing from the plant, last at ${when(data.plant.heardAt)}`} />} />
      {!data.assets.length && <EmptyState title="Nothing is registered yet" />}
      {places.map(({ id, name }) => {
        const here = things.filter((t) => (id ? t.asset.in === id : outside(t.asset.in)));
        return here.length ? (
          <Section key={id ?? "none"} title={name}>
            <DataTable label={`Equipment in ${name}`} columns={[{ id: "name", header: "Name" }, { id: "connection", header: "Connection" }, { id: "observed", header: "Last observed" }, { id: "standing", header: "Freshness" }, { id: "wanted", header: "Desired" }, { id: "open", header: "Open" }]}
              rows={here.map(({ asset, observed, desired, openIssues, openMaintenance, pendingOperations }) => ({
                key: asset.id,
                cells: {
                  name: <a data-in href={`/a/${asset.id}`}>{asset.name}</a>,
                  connection: asset.lifecycle === "in_service" ? <Connection observed={observed} /> : <StatusIndicator tone="neutral" label={words(asset.lifecycle)} />,
                  observed: observed && Object.entries(observed.readings).map(([n, r]) => <div key={n}>{words(n)}: {shown(r.value, r.unit)}</div>),
                  standing: <Standing observed={observed} />,
                  wanted: desired.length ? desired.map((d: { property: string; value: unknown; outcome: string }) => <div key={d.property}>{words(d.property)}: {shown(d.value)} <WantedOutcome outcome={d.outcome} /></div>) : null,
                  open: [openIssues && `${openIssues} issue${openIssues > 1 ? "s" : ""}`, openMaintenance && `${openMaintenance} maintenance`, pendingOperations && `${pendingOperations} awaiting approval`].filter(Boolean).join(", ") || null,
                },
              }))} />
          </Section>
        ) : null;
      })}
      {data.unassigned.length > 0 && <Section title="Connected, and not registered as anything" about="The plant knows these. Open the equipment one of them is, and connect it there."><ul className="facility-list">{data.unassigned.map((u) => <li key={u.resource}>{u.name} ({u.resource})</li>)}</ul></Section>}
    </div>
  );
}
