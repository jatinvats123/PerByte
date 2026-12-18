// Paid end-to-end run against a deployed gateway on Fiber testnet, with the real extension:
//   extension's Fiber node ─wss─► hub; gateway sponsors its deposit; hub opens a private channel;
//   LocalView fetches several MiB through the browser; every MiB is paid gateway → hub → browser.
//
//   LIVE_GATEWAY=https://<domain> npx tsx apps/sharer-extension/e2e/live.ts
// The Chrome profile is kept in data/live-profile, so a rerun reuses the same node and channel.
import fs from "node:fs";
import path from "node:path";
import { execFileSync } from "node:child_process";
import { fileURLToPath } from "node:url";
import puppeteer from "puppeteer-core";

const here = path.dirname(fileURLToPath(import.meta.url));
const GATEWAY = (process.env.LIVE_GATEWAY ?? "").replace(/\/$/, "");
if (!GATEWAY) throw new Error("set LIVE_GATEWAY");
const CHROME = process.env.CHROME ?? "C:/Program Files/Google/Chrome/Application/chrome.exe";
const PAGES = (process.env.LIVE_PAGES ?? "https://en.wikipedia.org/wiki/Donald_Trump,https://en.wikipedia.org/wiki/World_War_II,https://en.wikipedia.org/wiki/India").split(",");
const log = (...a: unknown[]) => console.log(`[${new Date().toISOString().slice(11, 19)}]`, ...a);
const sleep = (ms: number) => new Promise((r) => setTimeout(r, ms));

execFileSync(process.execPath, [path.join(here, "..", "build.mjs")], { env: { ...process.env, PERBYTE_GATEWAY_URL: GATEWAY }, stdio: "inherit" });
const profile = path.resolve(here, "../../../data/live-profile");
fs.mkdirSync(profile, { recursive: true });
const browser = await puppeteer.launch({ executablePath: CHROME, headless: true, pipe: true, userDataDir: profile, enableExtensions: true, args: ["--no-first-run", "--no-default-browser-check"] });
const results: Record<string, unknown> = {};
let ok = false;
try {
  const installed = (await browser.installExtension(path.join(here, "..", "dist"))) as unknown;
  const id = typeof installed === "string" ? installed : (installed as { id: string }).id;
  const popup = await browser.newPage();
  await popup.goto(`chrome-extension://${id}/popup.html`);
  type S = { phase: string; pubkey: string | null; address: string | null; hub: { connected: boolean }; liquidity: { state: string | null; detail: string | null; sponsorTx: string | null; fundingTx: string | null };
    channel: { state: string; localShannons: string } | null; ticksPaid: number; earnedShannons: string; settings: { enabled: boolean }; log: string[] };
  const status = () => popup.evaluate(() => chrome.runtime.sendMessage({ target: "offscreen", type: "status" })) as Promise<S>;
  let s = await status();
  for (let i = 0; i < 120 && !s?.pubkey; i++) { await sleep(1000); s = await status(); }
  log("node", s.pubkey, "address", s.address);
  if (!s.settings.enabled) await popup.evaluate(() => chrome.runtime.sendMessage({ target: "offscreen", type: "settings", patch: { enabled: true } }));

  // Channel: sponsorship + hub open + confirmation can take several minutes on testnet.
  const t0 = Date.now();
  let last = "";
  for (;;) {
    s = await status();
    const line = `${s.phase} hub=${s.hub.connected} liquidity=${s.liquidity.state}${s.liquidity.detail ? ` (${s.liquidity.detail})` : ""} channel=${s.channel?.state ?? "-"}`;
    if (line !== last) { log(line); last = line; }
    if (s.liquidity.state === "ready" && s.channel?.state === "ChannelReady") break;
    if (s.liquidity.state === "failed") throw new Error(`channel setup failed: ${s.liquidity.detail}`);
    if (Date.now() - t0 > 20 * 60_000) throw new Error("channel not ready after 20 minutes");
    await sleep(3000);
  }
  results.channelReadyMs = Date.now() - t0;
  results.sponsorTx = s.liquidity.sponsorTx;
  results.fundingTx = s.liquidity.fundingTx;
  log(`channel ready in ${Math.round((Date.now() - t0) / 1000)} s; sponsor ${s.liquidity.sponsorTx ?? "-"} funding ${s.liquidity.fundingTx ?? "-"}`);

  const net = (await (await fetch(`${GATEWAY}/api/network`)).json()) as { sharers: { country: string; client: string; liquidity: string; network: string | null; verified: boolean }[] };
  const me = net.sharers.find((x) => x.client === "browser" && x.liquidity === "ready");
  if (!me) throw new Error("gateway does not list a ready browser sharer");
  log(`gateway routes it as ${me.country} (${me.network ?? "network unknown"}, verified=${me.verified})`);

  const before = await status();
  const fetches = [];
  for (const url of PAGES) {
    const t = Date.now();
    const res = await fetch(`${GATEWAY}/api/localview/fetch`, { method: "POST", headers: { "Content-Type": "application/json" }, body: JSON.stringify({ url, country: me.country }) });
    const j = (await res.json()) as any;
    const row = { url, status: res.status, bytes: j.bytes, ms: Date.now() - t, payments: j.payments?.length ?? 0, exit: j.exit, error: j.message };
    log("fetch", JSON.stringify(row));
    fetches.push(row);
  }
  results.fetches = fetches;
  await sleep(5000);
  const after = await status();
  results.ticksPaidDuringRun = after.ticksPaid - (before.ticksPaid ?? 0);
  results.earnedCkb = Number(BigInt(after.earnedShannons)) / 1e8;
  results.channelLocalCkb = after.channel ? Number(BigInt(after.channel.localShannons)) / 1e8 : null;
  log(`ticks paid this session ${after.ticksPaid}; earned total ${results.earnedCkb} CKB; channel balance on the sharer side ${results.channelLocalCkb} CKB`);
  ok = fetches.every((f) => f.status === 200) && after.ticksPaid > 0;
  await popup.screenshot({ path: path.join(here, "live-popup.png"), fullPage: true });
  results.lastLog = after.log.slice(0, 12);
} catch (err) {
  results.error = (err as Error).message;
  log("FAILED", (err as Error).message);
} finally {
  await browser.close();
}
log("RESULT", JSON.stringify(results, null, 1));
process.exit(ok ? 0 : 1);
