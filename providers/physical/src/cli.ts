#!/usr/bin/env node
/**
 *   HA_TOKEN=… appport-physical homeassistant snapshot --url https://ha.example:8123 --label AppPort \
 *     --connection home --credential connection-1 [--previous physical.home.json] [--out physical.home.json] [--allow-insecure]
 *
 * Writes physical configuration for the entities carrying the label, for an operator to review and commit. The report
 * goes to stderr. The token is read from HA_TOKEN or, without it, from stdin; never from an argument, which other users
 * of the machine can see. Exit codes: 0 written (and, with --previous, nothing differs), 3 written and something differs
 * from --previous, 1 failed, 2 usage.
 */
import { readFileSync, writeFileSync } from "node:fs";
import { parseArgs } from "node:util";
import type { PhysicalConfiguration } from "./config.js";
import { buildSnapshot, differs, type SnapshotReport } from "./homeassistant/snapshot.js";
import { readHomeAssistant } from "./homeassistant/read.js";
import { PHYSICAL_CREDENTIALS } from "./provider.js";

const USAGE = "usage: HA_TOKEN=… appport-physical homeassistant snapshot --url <base url> --label <name or id> --connection <name> --credential <connection-1..4> [--previous <file>] [--out <file>] [--allow-insecure] [--language <code>]";

function fail(code: number, message: string): never {
  process.stderr.write(`${message}\n`);
  process.exit(code);
}

async function token(): Promise<string> {
  const fromEnv = process.env.HA_TOKEN?.trim();
  if (fromEnv) return fromEnv;
  if (process.stdin.isTTY) fail(2, "No token: set HA_TOKEN, or pipe the token on stdin. It is never taken as an argument.");
  const chunks: Buffer[] = [];
  for await (const chunk of process.stdin) chunks.push(chunk as Buffer);
  const read = Buffer.concat(chunks).toString("utf8").trim();
  if (!read) fail(2, "No token on stdin.");
  return read;
}

function describe(report: SnapshotReport): string {
  const lines = [`Home Assistant ${report.haVersion}, label ${report.label}: ${report.resources} entities.`];
  const each = (title: string, items: string[]) => { if (items.length) lines.push(`${title}:`, ...items.map((x) => `  ${x}`)); };
  each("Added", report.added);
  each("Removed", report.removed);
  each("Renamed", report.renamed.map((r) => `${r.from} -> ${r.to}`));
  each("Changed", report.changed);
  each("Left out", report.skipped.map((s) => `${s.entity}: ${s.reason}`));
  each("Typed names the host must choose", report.typedNames.map((t) => `${t.resource} ${t.capability}: "${t.name}" ${t.problem}`));
  if (report.withoutRegistry) lines.push(`${report.withoutRegistry} entities have no registry entry, so they cannot carry a label and cannot be selected.`);
  lines.push("No actuation is open to AI agents until you set agents: true on it.");
  return lines.join("\n");
}

async function main(): Promise<void> {
  const [group, command, ...rest] = process.argv.slice(2);
  if (group !== "homeassistant" || command !== "snapshot") fail(2, USAGE);
  if (rest.some((a) => /^--(token|access-token|password)(=|$)/.test(a))) fail(2, "A token is never taken as an argument: set HA_TOKEN, or pipe it on stdin.");
  let values;
  try {
    ({ values } = parseArgs({ args: rest, strict: true, options: {
      url: { type: "string" }, label: { type: "string" }, connection: { type: "string" }, credential: { type: "string" },
      previous: { type: "string" }, out: { type: "string" }, "allow-insecure": { type: "boolean" }, language: { type: "string" }
    } }));
  } catch (error) { fail(2, `${(error as Error).message}\n${USAGE}`); }
  const { url, label, connection, credential } = values;
  if (!url || !label || !connection || !credential) fail(2, USAGE);
  if (!(PHYSICAL_CREDENTIALS as readonly string[]).includes(credential)) fail(2, `--credential is one of ${PHYSICAL_CREDENTIALS.join(", ")}: the name of the host's custody slot, not the token`);
  let previous: PhysicalConfiguration | undefined;
  if (values.previous) {
    try { previous = JSON.parse(readFileSync(values.previous, "utf8")) as PhysicalConfiguration; } catch (error) { fail(1, `--previous: ${(error as Error).message}`); }
  }
  const secret = await token();
  const data = await readHomeAssistant({ url, token: secret, ...(values["allow-insecure"] ? { allowInsecure: true } : {}), ...(values.language ? { language: values.language } : {}) });
  const { config, report } = buildSnapshot(data, { url, label, connection, credential: credential as (typeof PHYSICAL_CREDENTIALS)[number], ...(values["allow-insecure"] ? { allowInsecure: true } : {}), ...(previous ? { previous } : {}) });
  const text = `${JSON.stringify(config, null, 2)}\n`;
  if (text.includes(secret)) fail(1, "The configuration would contain the token; nothing was written.");
  if (values.out) writeFileSync(values.out, text);
  else process.stdout.write(text);
  process.stderr.write(`${describe(report)}\n`);
  process.exitCode = previous && differs(report) ? 3 : 0;
}

main().catch((error: Error) => fail(1, error.message));
