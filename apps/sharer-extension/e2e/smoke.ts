// Smoke test of the real extension in headless Chrome: the in-browser Fiber node starts (fiber-js,
// against the public CKB testnet RPC), the sharer registers with a local gateway, takes LocalView
// fetch jobs, fetches public pages from this machine's connection and bills them with invoices
// from its own node. No channel exists here, so the gateway cannot actually pay: the pages stay
// under the one-MiB credit tick. Paid end-to-end runs need the hub (see docs/browser-sharer.md).
//
//   npx tsx apps/sharer-extension/e2e/smoke.ts
import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import { execFileSync } from "node:child_process";
import { fileURLToPath } from "node:url";
import pino from "pino";
import puppeteer from "puppeteer-core";
import { FiberRpcError } from "@perbyte/fiber";
import { loadConfig } from "../../gateway/src/config.ts";
import { startGateway } from "../../gateway/src/gateway.ts";

const here = path.dirname(fileURLToPath(import.meta.url));
const PORT = Number(process.env.SMOKE_PORT ?? 18080);
const CHROME = process.env.CHROME ?? "C:/Program Files/Google/Chrome/Application/chrome.exe";
const log = (...a: unknown[]) => console.log(`[${new Date().toISOString().slice(11, 19)}]`, ...a);
const until = async <T>(fn: () => T | Promise<T>, label: string, ms: number): Promise<NonNullable<T>> => {
  const end = Date.now() + ms;
  for (;;) {
    const v = await fn();
    if (v) return v as NonNullable<T>;
    if (Date.now() > end) throw new Error(`timed out: ${label}`);
    await new Promise((r) => setTimeout(r, 500));
  }
};

// Gateway with a stand-in payer node: it reads invoices as the sharer announced them (enough for
// the paymaster's checks) and reports "no route" for every payment, as a node without channels would.
const announced = new Map<string, { amount: string; paymentHash: string }>();
const node = {
  nodeInfo: async () => ({ version: "smoke", pubkey: "02" + "00".repeat(32), channel_count: "0x0", peers_count: "0x0" }),
  listChannels: async () => [],
  parseInvoice: async (inv: string) => {
    await new Promise((r) => setTimeout(r, 0)); // the harness records announced invoices after the paymaster's listener
    const a = announced.get(inv);
    if (!a) throw new Error("unknown invoice");
    return { currency: "Fibt", amount: "0x" + BigInt(a.amount).toString(16), data: { payment_hash: a.paymentHash, timestamp: "0x0", attrs: [] } };
  },
  sendPayment: async () => { throw new FiberRpcError("smoke", "send_payment", -32000, "Failed to build route, PathFind error: no path found", null); },
  getPayment: async () => { throw new Error("no payments"); },
  newInvoice: async () => { throw new Error("not used"); },
  getInvoice: async () => { throw new Error("not used"); },
};
const config = loadConfig({ PERBYTE_ENV: "test", PERBYTE_API_PORT: String(PORT), PERBYTE_PROXY_PORT: "0", PERBYTE_DB: ":memory:", PERBYTE_ADMIN_TOKEN: "smoke-admin-token-0123456789", PERBYTE_GEOIP_URL: "" });
const gw = await startGateway(config, node as never, pino({ level: process.env.SMOKE_LOG ?? "warn" }), { paymaster: { paymentTimeoutMs: 3_000 }, localviewSettleMs: 500 });
let invoices = 0;
gw.tunnels.on("session", (s) => s.on("invoice", (i: { invoice: string; amount: string; paymentHash: string }) => { invoices++; announced.set(i.invoice, i); }));
log(`gateway on :${gw.apiPort}`);

execFileSync(process.execPath, [path.join(here, "..", "build.mjs")], { env: { ...process.env, PERBYTE_GATEWAY_URL: `http://127.0.0.1:${PORT}` }, stdio: "inherit" });
const profile = fs.mkdtempSync(path.join(os.tmpdir(), "perbyte-smoke-"));
const browser = await puppeteer.launch({ executablePath: CHROME, headless: true, pipe: true, userDataDir: profile, enableExtensions: true, args: ["--no-first-run", "--no-default-browser-check"] });
const results: Record<string, unknown> = {};
let failed = false;
try {
  browser.on("targetcreated", async (t) => {
    if (t.type() === "service_worker") { const w = await t.worker(); w?.on("console", (m) => log("[sw]", m.text().slice(0, 300))); return; }
    if (!t.url().includes("offscreen.html")) return;
    const p = await t.asPage().catch(() => null);
    p?.on("console", (m) => log("[offscreen]", m.text().slice(0, 300)));
    p?.on("pageerror", (e) => log("[offscreen error]", String(e).slice(0, 300)));
  });
  const installed = (await browser.installExtension(path.join(here, "..", "dist"))) as unknown;
  const id = typeof installed === "string" ? installed : (installed as { id: string }).id;
  log("extension", id);
  const popup = await browser.newPage();
  await popup.goto(`chrome-extension://${id}/popup.html`);
  const t0 = Date.now();
  await until(() => popup.$eval("[data-step=node]", (el) => el.className === "done"), "in-browser Fiber node started", 180_000);
  results.nodeStartMs = Date.now() - t0;
  log(`Fiber node up in ${results.nodeStartMs} ms`);
  await popup.click(".switch span");
  const session = await until(() => gw.tunnels.list().find((s) => s.info.client === "browser"), "browser sharer connected", 60_000);
  log(`sharer connected: ${session.pubkey.slice(0, 12)} declared ${session.declaredCountry}, capabilities ${session.info.capabilities}`);
  await until(() => invoices > 0, "first invoice from the in-browser node", 60_000);
  log(`invoices announced by the browser node: ${invoices}`);

  const fetchVia = async (url: string) => {
    const res = await fetch(`http://127.0.0.1:${PORT}/api/localview/fetch`, { method: "POST", headers: { "Content-Type": "application/json" }, body: JSON.stringify({ url, country: session.country }) });
    return { status: res.status, json: (await res.json()) as any };
  };
  const ex = await fetchVia("https://example.com/");
  log("example.com:", ex.status, ex.json.title ?? ex.json.facts?.title, ex.json.bytes, "bytes", ex.json.timing ?? ex.json.message);
  results.example = { status: ex.status, title: ex.json.facts?.title, bytes: ex.json.bytes, timing: ex.json.timing, error: ex.json.message };
  if (ex.status !== 200 || ex.json.facts?.title !== "Example Domain") failed = true;

  const where = await fetchVia("https://ipinfo.io/json");
  let exitIp: string | null = null;
  if (where.status === 200) {
    const body = await (await fetch(`http://127.0.0.1:${PORT}${where.json.preview.rawPath}`)).text();
    try { exitIp = JSON.parse(body).ip ?? null; } catch { exitIp = null; }
  }
  log("ipinfo.io via the sharer:", where.status, exitIp ? `exit ${exitIp.split(".").slice(0, 2).join(".")}.x.x` : where.json.message);
  results.ipinfo = { status: where.status, sawExitIp: Boolean(exitIp), error: where.status === 200 ? undefined : where.json.message };
  if (where.status !== 200) failed = true;

  const jobs = await popup.$$eval(".jobs li", (lis) => lis.map((l) => l.textContent));
  log("popup jobs:", jobs.join(" | "));
  results.popupJobs = jobs.length;
  await popup.screenshot({ path: path.join(here, "smoke-popup.png"), fullPage: true });
} catch (err) {
  failed = true;
  results.error = (err as Error).message;
  log("FAILED:", (err as Error).message);
} finally {
  await browser.close();
  await gw.close();
  fs.rmSync(profile, { recursive: true, force: true });
}
log("RESULT", JSON.stringify(results));
process.exit(failed ? 1 : 0);
