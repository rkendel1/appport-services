/**
 * What makes the piece in `../piece`, which is written as Activepieces writes its own, a package of ours:
 *   node prepare.mjs name <piece in the checkout>              its name, logo and description, before it is built
 *   node prepare.mjs package <piece in the checkout> <folder>  the built piece with README, logo and all licences
 */
import { copyFileSync, cpSync, mkdtempSync, readdirSync, readFileSync, rmSync, writeFileSync } from "node:fs";
import { createRequire } from "node:module";
import { tmpdir } from "node:os";
import { join, relative, resolve } from "node:path";
import { fileURLToPath } from "node:url";

const here = fileURLToPath(new URL(".", import.meta.url));
const [task, folder, target] = process.argv.slice(2);
const piece = resolve(folder), checkout = resolve(piece, "../../../..");
const read = (file) => JSON.parse(readFileSync(file, "utf8"));
const NAME = "@appport/piece-appport";

function name() {
  const manifest = read(join(piece, "package.json"));
  writeFileSync(join(piece, "package.json"), `${JSON.stringify({
    ...manifest, name: NAME,
    description: "Activepieces piece for AppPort: the capabilities and events of any application, service or device that speaks it",
    keywords: ["activepieces", "activepieces-piece", "appport", "automation", "mcp"],
    license: "Apache-2.0",
    publishConfig: { access: "public" },
  }, null, 2)}\n`);
  const index = join(piece, "src/index.ts"), source = readFileSync(index, "utf8");
  const ours = source.replace(/logoUrl: '[^']+'/, `logoUrl: 'https://cdn.jsdelivr.net/npm/${NAME}@${manifest.version}/logo.png'`);
  if (ours === source) throw new Error("src/index.ts has no logoUrl to replace");
  writeFileSync(index, ours);
}

async function pack() {
  const built = join(piece, "dist");
  const manifest = read(join(built, "package.json"));
  if (manifest.name !== NAME || Object.keys(manifest.dependencies).length > 0) throw new Error(`Expected ${NAME} without dependencies, found ${manifest.name} with ${JSON.stringify(manifest.dependencies)}`);
  cpSync(built, target, { recursive: true, filter: (file) => !file.endsWith(".tgz") });
  writeFileSync(join(target, "package.json"), `${JSON.stringify({ ...manifest, files: [...manifest.files, "logo.png", "THIRD-PARTY-LICENSES"] }, null, 2)}\n`);
  for (const file of ["README.md", "logo.png"]) copyFileSync(join(here, file), join(target, file));
  copyFileSync(join(here, "../../../LICENSE"), join(target, "LICENSE"));
  writeFileSync(join(target, "THIRD-PARTY-LICENSES"), await notices());
}

/** The bundle holds code of others, and their licences ask to be passed on. The bundler's own record says whose code is in it. */
async function notices() {
  const require = createRequire(join(checkout, "package.json"));
  const esbuild = require("esbuild");
  let record;
  require.cache[require.resolve("esbuild")].exports = { ...esbuild, build: async (options) => { const result = await esbuild.build(options); record = result.metafile; return result; } };
  require("ts-node").register({ project: join(checkout, "packages/cli/tsconfig.json"), transpileOnly: true });
  const { bundlePieceUtils } = require(join(checkout, "packages/cli/src/lib/utils/bundle-piece-utils.ts"));
  const scratch = mkdtempSync(join(tmpdir(), "appport-piece-"));
  try { await bundlePieceUtils.bundlePiece({ piecePath: piece, distPath: scratch, repoRoot: checkout }); } finally { rmSync(scratch, { recursive: true, force: true }); }

  const files = Object.values(record.outputs).flatMap(({ inputs }) => Object.keys(inputs)).map((file) => relative(checkout, resolve(file)));
  // Activepieces is MIT, except what is in folders named `ee`.
  const enterprise = files.find((file) => !file.startsWith("node_modules/") && file.split("/").includes("ee"));
  if (enterprise) throw new Error(`${enterprise} is under Activepieces' enterprise licence and may not be published`);
  const folders = new Set(files.map((file) => /^(?:.*\/)?node_modules\/(?:@[^/]+\/)?[^/]+/.exec(file)?.[0]).filter(Boolean));
  const texts = [...folders].sort().map((folder) => {
    const at = join(checkout, folder), { name, version, license } = read(join(at, "package.json"));
    const file = readdirSync(at).find((entry) => /^licen[cs]e/i.test(entry));
    if (!file || license !== "MIT") throw new Error(`${name} ${version} (${license}, ${file ?? "no licence file"}) needs a look before it is published`);
    return `${name} ${version}\n\n${readFileSync(join(at, file), "utf8").trim()}`;
  });
  const activepieces = `Activepieces, the framework and common libraries of its pieces\n\n${readFileSync(join(checkout, "LICENSE"), "utf8").trim()}`;
  return `${["The file src/index.js contains code from these projects.", activepieces, ...texts].join(`\n\n${"-".repeat(80)}\n\n`)}\n`;
}

await { name, package: pack }[task]();
