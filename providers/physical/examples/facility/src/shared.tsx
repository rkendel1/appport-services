import { useState, type ReactNode } from "react";
import { ErrorPanel, FreshnessLabel, StatusIndicator, type Tone } from "@stack-ui/react";
import type { ResultOf } from "@feltdb/feltkit/client";
import type { api } from "../feltkit/_generated/api";

export type Detail = ResultOf<typeof api.facility.detail>;
export type Observed = NonNullable<Detail["observed"]>;
export type Operation = Detail["operations"][number];

export const when = (at: string | null | undefined) => (at ? new Date(at).toLocaleString(undefined, { dateStyle: "medium", timeStyle: "medium" }) : "never");
const UNITS: Record<string, string> = { celsius: "°C" };
export const shown = (value: unknown, unit?: string) => `${typeof value === "number" ? Math.round(value * 10) / 10 : typeof value === "object" ? JSON.stringify(value) : String(value)}${unit ? ` ${UNITS[unit] ?? unit}` : ""}`;
const PROPERTIES: Record<string, string> = { rpm: "Speed", bearingC: "Bearing temperature" };
export const words = (name: string) => PROPERTIES[name] ?? name.replace(/[_.]/g, " ").replace(/([a-z])([A-Z])/g, "$1 $2").replace(/^./, (c) => c.toUpperCase());
export const who = (by: string, onBehalfOf?: string) => (by === "component:eve" ? `EVE${onBehalfOf ? ", for a person of the organization" : ""}` : by);

/** What each status says is known, and no more: a device's word is not an observation, and silence is not failure. */
const STATUS: Record<string, [Tone, string]> = {
  pending_approval: ["attention", "Waiting for approval"], dispatched: ["progress", "Sent"], acknowledged: ["progress", "Acknowledged by the device"],
  executed: ["progress", "The device reports it done"], verified: ["positive", "Verified by observation"], not_achieved: ["critical", "Did not take effect"],
  failed: ["critical", "Not done"], refused: ["critical", "Not permitted"], unknown: ["unknown", "Unknown: it may have happened"],
  rejected: ["neutral", "Declined"], withdrawn: ["neutral", "Withdrawn"], expired: ["neutral", "Expired without approval"],
};
export const OperationStatus = ({ status }: { status: string }) => { const [tone, label] = STATUS[status] ?? ["unknown" as const, status]; return <StatusIndicator tone={tone} label={label} />; };

const WANTED: Record<string, [Tone, string]> = {
  waiting: ["progress", "not observed yet"], achieved: ["positive", "observed"], missed: ["critical", "not reached"], drifted: ["attention", "changed since"], unresolved: ["unknown", "unknown"],
};
export const WantedOutcome = ({ outcome }: { outcome: string }) => { const [tone, label] = WANTED[outcome] ?? ["unknown" as const, outcome]; return <StatusIndicator tone={tone} label={label} />; };

/** How far what was last observed can be taken as how it is. */
export function Standing({ observed }: { observed: Observed | null }) {
  if (!observed) return <span className="facility-quiet">Not connected</span>;
  return <FreshnessLabel freshness={observed.standing === "current" ? "live" : observed.standing} {...(observed.lastObservedAt ? { asOf: observed.lastObservedAt } : {})} />;
}
export const Connection = ({ observed }: { observed: Observed | null }) =>
  observed && <StatusIndicator tone={observed.standing === "unknown" ? "unknown" : observed.availability === "connected" ? "positive" : "critical"} label={observed.standing === "unknown" ? "Not known" : words(observed.availability)} />;

/** An observation in words: what it said, and nothing it did not. */
export const says = (o: { type: string; data: Record<string, any> }) =>
  o.type === "state.reported" ? Object.entries(o.data.properties ?? {}).map(([n, v]) => `${words(n)} ${shown(v)}`).join(", ")
    : o.type === "availability.changed" ? `${words(String(o.data.from ?? "unknown"))} to ${String(o.data.to)}`
      : [o.data.code, o.data.message].filter(Boolean).join(": ") || JSON.stringify(o.data);

export const Section = ({ title, about, children }: { title: string; about?: ReactNode; children: ReactNode }) => <section className="facility-section"><h2>{title}</h2>{about && <p>{about}</p>}{children}</section>;

export type Problem = { code?: string; message: string; details?: { unknown?: string } };
/** Runs something a person asked for and keeps what went wrong, to show beside it. */
export function useDoing() {
  const [busy, setBusy] = useState(false), [problem, setProblem] = useState<Problem | null>(null);
  const run = async (work: () => Promise<unknown>) => {
    setBusy(true); setProblem(null);
    try { await work(); return true; } catch (error) { setProblem(error as Problem); return false; } finally { setBusy(false); }
  };
  return { busy, problem, run, shown: problem && <ErrorPanel title="That was not done" message={problem.message} {...(problem.code ? { code: problem.code } : {})} /> };
}
