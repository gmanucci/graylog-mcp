// Bundles the server into dist/, which the plugin runs without an install step.
// The output is left unminified, and dependencies are split from our own code, so that it can be reviewed.
import { readdirSync, readFileSync, rmSync, writeFileSync } from "node:fs";
import { build } from "esbuild";

rmSync("dist", { recursive: true, force: true });
const { metafile } = await build({
  entryPoints: {
    "graylog-mcp": "src/index.ts",
    // Extra entry points only exist to split the dependencies into files of a reviewable size.
    "vendor/zod-v3": "zod/v3",
    "vendor/zod-core": "zod/v4/core",
    "vendor/zod-schemas": "./node_modules/zod/v4/core/schemas.js",
    "vendor/zod-json-schema": "./node_modules/zod/v4/core/to-json-schema.js",
    "vendor/zod": "zod",
    "vendor/ajv": "ajv",
    "vendor/ajv-codegen": "./node_modules/ajv/dist/compile/codegen/index.js",
    "vendor/mcp-types": "@modelcontextprotocol/sdk/types.js",
  },
  outdir: "dist",
  chunkNames: "vendor/[name]-[hash]",
  bundle: true,
  splitting: true,
  platform: "node",
  target: "node20",
  format: "esm",
  metafile: true,
  plugins: [
    {
      name: "english-only",
      setup(b) {
        // zod bundles error messages in some 50 languages; only English is used.
        b.onLoad({ filter: /zod[\\/]v4[\\/]locales[\\/]index\.js$/ }, () => ({ contents: 'export { default as en } from "./en.js";' }));
      },
    },
  ],
});

const LIMIT = 256 * 1024; // Claude's plugin directory holds larger files back for manual review.
for (const [file, { bytes }] of Object.entries(metafile.outputs)) {
  console.log(`${file}  ${Math.round(bytes / 1024)} KiB`);
  if (bytes >= LIMIT) throw new Error(`${file} is over ${LIMIT} bytes`);
}

// The bundled dependencies' licences require their notices to be included.
const packages = new Set(Object.keys(metafile.inputs).flatMap((f) => f.match(/^node_modules\/(?:@[^/]+\/)?[^/]+/) ?? []));
const notices = [...packages].sort().map((dir) => {
  const { name, version, license } = JSON.parse(readFileSync(`${dir}/package.json`, "utf8"));
  const file = readdirSync(dir).find((f) => /^licen[cs]e/i.test(f));
  if (!file) throw new Error(`${name} has no licence file`);
  return `${name} ${version} (${license})\n\n${readFileSync(`${dir}/${file}`, "utf8").trim()}\n`;
});
writeFileSync("dist/THIRD_PARTY_LICENSES.txt", notices.join(`\n${"-".repeat(72)}\n\n`));
