// Bundles the optional in-browser buyer Fiber wallet (fiber-js WASM + ccc) with esbuild into
// apps/web/public/wallet/wallet.js so Vite never has to process the ~16 MiB WASM bundle.
// Lazy-loaded on /localview only when the visitor clicks "Pay with my own Fiber wallet (testnet)".
import * as esbuild from "esbuild";
import fs from "node:fs";
import path from "node:path";
import { fileURLToPath } from "node:url";

const here = path.dirname(fileURLToPath(import.meta.url));
const out = path.resolve(here, "../public/wallet");
fs.mkdirSync(out, { recursive: true });

const ckbRpc = process.env.PERBYTE_CKB_RPC ?? "https://testnet.ckbapp.dev/";

await esbuild.build({
  entryPoints: { wallet: path.join(here, "entry.ts") },
  absWorkingDir: here,
  bundle: true,
  format: "iife",
  globalName: "PerByteBuyerWallet",
  platform: "browser",
  target: "chrome120",
  outdir: out,
  logLevel: "warning",
  define: { __CKB_RPC__: JSON.stringify(ckbRpc) },
  loader: { ".json": "json" },
});

const file = path.join(out, "wallet.js");
console.log(`built ${file} (${(fs.statSync(file).size / 1048576).toFixed(1)} MiB)`);
