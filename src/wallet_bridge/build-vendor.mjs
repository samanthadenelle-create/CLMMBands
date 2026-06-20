import * as esbuild from "esbuild";
import { mkdirSync } from "node:fs";
import { dirname, join } from "node:path";
import { fileURLToPath } from "node:url";

const root = dirname(fileURLToPath(import.meta.url));
const vendorDir = join(root, "vendor");
mkdirSync(vendorDir, { recursive: true });

const bundles = [
  {
    outfile: join(vendorDir, "solana-web3.js"),
    entry: join(root, "vendor-entry-solana.mjs"),
  },
  {
    outfile: join(vendorDir, "wallet-standard-app.js"),
    entry: join(root, "vendor-entry-ws-app.mjs"),
  },
  {
    outfile: join(vendorDir, "wallet-standard-features.js"),
    entry: join(root, "vendor-entry-ws-features.mjs"),
  },
];

for (const bundle of bundles) {
  await esbuild.build({
    entryPoints: [bundle.entry],
    outfile: bundle.outfile,
    bundle: true,
    format: "esm",
    platform: "browser",
    target: ["chrome100", "firefox100", "safari15"],
    minify: true,
    sourcemap: false,
    logLevel: "info",
  });
  console.log(`Wrote ${bundle.outfile}`);
}