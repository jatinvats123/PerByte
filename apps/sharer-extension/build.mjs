// Builds the extension into dist/ (load it unpacked from chrome://extensions).
//   PERBYTE_GATEWAY_URL  gateway the sharer connects to (default http://127.0.0.1:8080)
//   PERBYTE_CKB_RPC      CKB testnet RPC for the in-browser Fiber node
//   PERBYTE_ZIP          also write dist/ as a zip here (the website serves it for download)
import * as esbuild from "esbuild";
import fs from "node:fs";
import path from "node:path";
import zlib from "node:zlib";
import { fileURLToPath } from "node:url";

const here = path.dirname(fileURLToPath(import.meta.url));
const out = path.join(here, "dist");
fs.rmSync(out, { recursive: true, force: true });
fs.mkdirSync(out, { recursive: true });

const gateway = (process.env.PERBYTE_GATEWAY_URL ?? "http://127.0.0.1:8080").replace(/\/$/, "");
const ckbRpc = process.env.PERBYTE_CKB_RPC ?? "https://testnet.ckbapp.dev/";
const pkg = JSON.parse(fs.readFileSync(path.join(here, "package.json"), "utf8"));

await esbuild.build({
  entryPoints: { sw: "src/sw.ts", offscreen: "src/offscreen.ts", popup: "src/popup.ts" },
  absWorkingDir: here,
  bundle: true,
  format: "iife",
  platform: "browser",
  target: "chrome120",
  outdir: out,
  logLevel: "warning",
  define: { __GATEWAY_URL__: JSON.stringify(gateway), __CKB_RPC__: JSON.stringify(ckbRpc) },
  loader: { ".json": "json" },
});

for (const f of fs.readdirSync(path.join(here, "static"))) fs.copyFileSync(path.join(here, "static", f), path.join(out, f));

// Icons: a green rounded square, drawn here so the repo needs no binary assets.
function png(size) {
  const raw = Buffer.alloc((size * 4 + 1) * size);
  const r = size * 0.22;
  for (let y = 0; y < size; y++) {
    raw[y * (size * 4 + 1)] = 0;
    for (let x = 0; x < size; x++) {
      const dx = Math.max(r - x, 0, x - (size - 1 - r)), dy = Math.max(r - y, 0, y - (size - 1 - r));
      const inside = dx * dx + dy * dy <= r * r;
      const ring = Math.hypot(x - size / 2, y - size / 2);
      const hole = ring < size * 0.18 || (ring > size * 0.3 && ring < size * 0.36);
      const i = y * (size * 4 + 1) + 1 + x * 4;
      const t = y / size;
      raw[i] = hole ? 7 : Math.round(61 - 40 * t); raw[i + 1] = hole ? 20 : Math.round(220 - 80 * t); raw[i + 2] = hole ? 14 : Math.round(151 - 70 * t);
      raw[i + 3] = inside ? 255 : 0;
    }
  }
  const crcTable = Array.from({ length: 256 }, (_, n) => { let c = n; for (let k = 0; k < 8; k++) c = c & 1 ? 0xedb88320 ^ (c >>> 1) : c >>> 1; return c >>> 0; });
  const crc = (b) => { let c = 0xffffffff; for (const x of b) c = crcTable[(c ^ x) & 0xff] ^ (c >>> 8); return (c ^ 0xffffffff) >>> 0; };
  const chunkOf = (type, data) => { const len = Buffer.alloc(4); len.writeUInt32BE(data.length); const td = Buffer.concat([Buffer.from(type), data]); const c = Buffer.alloc(4); c.writeUInt32BE(crc(td)); return Buffer.concat([len, td, c]); };
  const ihdr = Buffer.alloc(13); ihdr.writeUInt32BE(size, 0); ihdr.writeUInt32BE(size, 4); ihdr[8] = 8; ihdr[9] = 6;
  return Buffer.concat([Buffer.from([137, 80, 78, 71, 13, 10, 26, 10]), chunkOf("IHDR", ihdr), chunkOf("IDAT", zlib.deflateSync(raw)), chunkOf("IEND", Buffer.alloc(0))]);
}
for (const s of [16, 48, 128]) fs.writeFileSync(path.join(out, `icon${s}.png`), png(s));

fs.writeFileSync(path.join(out, "manifest.json"), JSON.stringify({
  manifest_version: 3,
  name: "PerByte Share",
  version: pkg.version,
  description: "Share your home bandwidth for verified page fetches and get paid per MiB over Fiber Network, from a Fiber node inside your browser.",
  icons: { 16: "icon16.png", 48: "icon48.png", 128: "icon128.png" },
  action: { default_popup: "popup.html", default_title: "PerByte Share", default_icon: { 16: "icon16.png", 48: "icon48.png" } },
  background: { service_worker: "sw.js" },
  permissions: ["offscreen", "alarms"],
  host_permissions: ["<all_urls>"],
  // fiber-js needs SharedArrayBuffer (cross-origin isolation) and WebAssembly.
  cross_origin_embedder_policy: { value: "require-corp" },
  cross_origin_opener_policy: { value: "same-origin" },
  content_security_policy: { extension_pages: "script-src 'self' 'wasm-unsafe-eval'; object-src 'self'" },
}, null, 2));

const size = fs.readdirSync(out).reduce((a, f) => a + fs.statSync(path.join(out, f)).size, 0);
console.log(`built ${out} (${(size / 1048576).toFixed(1)} MiB) → gateway ${gateway}`);

// A plain zip (deflate) of dist/, inside a perbyte-share/ folder, so no zip tool is needed.
if (process.env.PERBYTE_ZIP) {
  const crcTable = Array.from({ length: 256 }, (_, n) => { let c = n; for (let k = 0; k < 8; k++) c = c & 1 ? 0xedb88320 ^ (c >>> 1) : c >>> 1; return c >>> 0; });
  const crc32 = (b) => { let c = 0xffffffff; for (const x of b) c = crcTable[(c ^ x) & 0xff] ^ (c >>> 8); return (c ^ 0xffffffff) >>> 0; };
  const files = [];
  const walk = (dir, rel) => { for (const f of fs.readdirSync(dir).sort()) { const p = path.join(dir, f); if (fs.statSync(p).isDirectory()) walk(p, `${rel}${f}/`); else files.push([`${rel}${f}`, p]); } };
  walk(out, "perbyte-share/");
  const local = [], central = [];
  let offset = 0;
  for (const [name, p] of files) {
    const data = fs.readFileSync(p), packed = zlib.deflateRawSync(data, { level: 9 }), nameBuf = Buffer.from(name), crc = crc32(data);
    const h = Buffer.alloc(30); h.writeUInt32LE(0x04034b50, 0); h.writeUInt16LE(20, 4); h.writeUInt16LE(0x0800, 6); h.writeUInt16LE(8, 8);
    h.writeUInt32LE(0, 10); h.writeUInt32LE(crc, 14); h.writeUInt32LE(packed.length, 18); h.writeUInt32LE(data.length, 22); h.writeUInt16LE(nameBuf.length, 26);
    local.push(h, nameBuf, packed);
    const c = Buffer.alloc(46); c.writeUInt32LE(0x02014b50, 0); c.writeUInt16LE(20, 4); c.writeUInt16LE(20, 6); c.writeUInt16LE(0x0800, 8); c.writeUInt16LE(8, 10);
    c.writeUInt32LE(0, 12); c.writeUInt32LE(crc, 16); c.writeUInt32LE(packed.length, 20); c.writeUInt32LE(data.length, 24); c.writeUInt16LE(nameBuf.length, 28); c.writeUInt32LE(offset, 42);
    central.push(c, nameBuf);
    offset += 30 + nameBuf.length + packed.length;
  }
  const cd = Buffer.concat(central);
  const end = Buffer.alloc(22); end.writeUInt32LE(0x06054b50, 0); end.writeUInt16LE(files.length, 8); end.writeUInt16LE(files.length, 10); end.writeUInt32LE(cd.length, 12); end.writeUInt32LE(offset, 16);
  fs.mkdirSync(path.dirname(path.resolve(process.env.PERBYTE_ZIP)), { recursive: true });
  fs.writeFileSync(process.env.PERBYTE_ZIP, Buffer.concat([...local, cd, end]));
  console.log(`zipped ${files.length} files → ${process.env.PERBYTE_ZIP} (${(fs.statSync(process.env.PERBYTE_ZIP).size / 1048576).toFixed(1)} MiB)`);
}
