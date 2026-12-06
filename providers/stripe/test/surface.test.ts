/**
 * R2: the public surface is exactly what the README documents ("Public API"), so a consumer (SaaSKit) can depend on
 * these names alone and upgrades need no rewrites. Adding or removing an export fails here until the README says so.
 */
import { test } from "node:test";
import assert from "node:assert/strict";
import { readFileSync } from "node:fs";
import { dirname, resolve } from "node:path";
import { fileURLToPath } from "node:url";

const root = resolve(dirname(fileURLToPath(import.meta.url)), "../..");
const pkg = JSON.parse(readFileSync(resolve(root, "package.json"), "utf8"));
const readme = readFileSync(resolve(root, "README.md"), "utf8");

/** The README's "Public API" section: for each entry point, `values: a, b` and `types: c, d` lines. */
function documented(): Record<string, { values: string[]; types: string[] }> {
  const section = readme.split(/^## Public API$/m)[1]?.split(/^## /m)[0];
  assert.ok(section, "README has a Public API section");
  const out: Record<string, { values: string[]; types: string[] }> = {};
  let current = "";
  for (const line of section.split("\n")) {
    const entry = /^### `(@appport\/stripe[^`]*)`/.exec(line);
    if (entry) out[(current = entry[1]!)] = { values: [], types: [] };
    const list = /^- (values|types): (.*)$/.exec(line);
    if (list && current) out[current]![list[1] as "values" | "types"] = [...list[2]!.matchAll(/`([^`]+)`/g)].map((m) => m[1]!).sort();
  }
  return out;
}

function declaredTypes(file: string): string[] {
  const source = readFileSync(resolve(root, file), "utf8");
  const names: string[] = [];
  for (const block of source.matchAll(/export (type )?\{([^}]*)\}/g)) {
    for (const part of block[2]!.split(",").map((p) => p.trim()).filter(Boolean)) {
      const isType = !!block[1] || part.startsWith("type ");
      const name = part.replace(/^type /, "").split(/\s+as\s+/).pop()!.trim();
      if (isType) names.push(name);
    }
  }
  return names.sort();
}

const entries: Record<string, { module: string; dts: string }> = {
  "@appport/stripe": { module: "../src/index.js", dts: "dist/src/index.d.ts" },
  "@appport/stripe/client": { module: "../src/client.js", dts: "dist/src/client.d.ts" },
  "@appport/stripe/testing": { module: "../src/testing/index.js", dts: "dist/src/testing/index.d.ts" }
};

test("package.json exposes exactly the documented entry points", () => {
  assert.deepEqual(Object.keys(pkg.exports).sort(), [".", "./client", "./package.json", "./testing"]);
  assert.deepEqual(Object.keys(documented()).sort(), Object.keys(entries).sort());
});

for (const [name, entry] of Object.entries(entries)) {
  test(`${name}: runtime and type exports are exactly the documented ones`, async () => {
    const doc = documented()[name]!;
    const module = await import(entry.module);
    assert.deepEqual(Object.keys(module).sort(), doc.values, `runtime exports of ${name}`);
    assert.deepEqual(declaredTypes(entry.dts), doc.types, `type exports of ${name}`);
  });
}
