/**
 * An inspector's rounds, as an AppBoundry artifact: a WebAssembly guest with no network, no credential and no device
 * code. It names the capabilities it needs; the operator binds them to whoever provides them (here, the facility).
 */
import { feltkit, s } from "@feltdb/feltkit";

export const app = feltkit({
  name: "rounds",
  roles: { inspector: ["rounds.read", "rounds.write"] },
  requires: [
    { name: "physical.resources.state", versions: "1", purpose: "Record what equipment reads during a round" },
    { name: "physical.actuate", versions: "1", purpose: "Slow equipment down when an inspector finds it unsafe", optional: true },
  ],
  dev: { users: [{ id: "ines", name: "Ines (inspector)", roles: ["inspector"] }] },
});

export const checks = app.collection("checks", { resource: s.string(), by: s.string(), at: s.string(), availability: s.string(), readings: s.record(s.unknown()) });
export const slowdowns = app.collection("slowdowns", { key: s.string(), resource: s.string(), by: s.string(), outcome: s.string(), detail: s.optional(s.string()) }, { unique: [{ fields: ["key"] }] });
