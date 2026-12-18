// Live failover on Fiber testnet with two real browser sharers in the same country:
//   1. both extensions start their in-browser Fiber nodes and get channels from the hub;
//   2. a LocalView download starts; whichever browser carries it is shut down midway;
//   3. the gateway finishes the download through the other browser, and every sharer that relayed a full MiB is paid over Fiber.
//
//   LIVE_GATEWAY=https://<domain> npx tsx apps/sharer-extension/e2e/failover.ts
// Profiles: data/live-profile (the existing test sharer) and data/live-profile-2 (a second one;
// its first run is sponsored by the operator wallet). Both are marked as the "test" cohort after.
import fs from "node:fs";
import path from "node:path";
import { execFileSync } from "node:child_process";
import { fileURLToPath } from "node:url";
import puppeteer, { type Browser, type Page } from "puppeteer-core";

const here = path.dirname(fileURLToPath(import.meta.url));
const GATEWAY = (process.env.LIVE_GATEWAY ?? "").replace(/\/$/, "");
if (!GATEWAY) throw new Error("set LIVE_GATEWAY");
const CHROME = process.env.CHROME ?? "C:/Program Files/Google/Chrome/Application/chrome.exe";
const URL_ = process.env.LIVE_PAGE ?? "https://en.wikipedia.org/wiki/List_of_Falcon_9_and_Falcon_Heavy_launches";
const KILL_AT = Number(process.env.LIVE_KILL_AT ?? 600 * 1024);
// A browser reads ahead of what it has relayed; waiting a little lets more than a MiB reach the gateway first.
const KILL_AFTER_MS = Number(process.env.LIVE_KILL_AFTER_MS ?? 0);
const admin = JSON.parse(fs.readFileSync(path.resolve(here, "../../../data/deploy.json"), "utf8")).adminToken as string;
const log = (...a: unknown[]) => console.log(`[${new Date().toISOString().slice(11, 19)}]`, ...a);
const sleep = (ms: number) => new Promise((r) => setTimeout(r, ms));

type S = { phase: string; pubkey: string | null; liquidity: { state: string | null; detail: string | null; sponsorTx: string | null; fundingTx: string | null };
  channel: { state: string } | null; ticksPaid: number; settings: { enabled: boolean }; jobs: { id: number; host: string; startedAt: number; bytes: number; outcome: string | null }[] };
interface Sharer { name: string; browser: Browser; popup: Page; status: () => Promise<S>; pubkey: string; closed: boolean }

execFileSync(process.execPath, [path.join(here, "..", "build.mjs")], { env: { ...process.env, PERBYTE_GATEWAY_URL: GATEWAY }, stdio: "inherit" });

async function start(name: string, dir: string): Promise<Sharer> {
  const profile = path.resolve(here, "../../../data", dir);
  fs.mkdirSync(profile, { recursive: true });
  const browser = await puppeteer.launch({ executablePath: CHROME, headless: true, pipe: true, userDataDir: profile, enableExtensions: true, args: ["--no-first-run", "--no-default-browser-check"] });
  const installed = (await browser.installExtension(path.join(here, "..", "dist"))) as unknown;
  const id = typeof installed === "string" ? installed : (installed as { id: string }).id;
  const popup = await browser.newPage();
  await popup.goto(`chrome-extension://${id}/popup.html`);
  const status = () => popup.evaluate(() => chrome.runtime.sendMessage({ target: "offscreen", type: "status" })) as Promise<S>;
  let s = await status();
  for (let i = 0; i < 120 && !s?.pubkey; i++) { await sleep(1000); s = await status(); }
  if (!s.settings.enabled) await popup.evaluate(() => chrome.runtime.sendMessage({ target: "offscreen", type: "settings", patch: { enabled: true } }));
  const t0 = Date.now();
  let last = "";
  for (;;) {
    s = await status();
    const line = `${s.phase} liquidity=${s.liquidity.state}${s.liquidity.detail ? ` (${s.liquidity.detail})` : ""} channel=${s.channel?.state ?? "-"}`;
    if (line !== last) { log(name, line); last = line; }
    if (s.liquidity.state === "ready" && s.channel?.state === "ChannelReady") break;
    if (s.liquidity.state === "failed") throw new Error(`${name}: channel setup failed: ${s.liquidity.detail}`);
    if (Date.now() - t0 > 20 * 60_000) throw new Error(`${name}: channel not ready after 20 minutes`);
    await sleep(3000);
  }
  log(name, `ready in ${Math.round((Date.now() - t0) / 1000)} s · node ${s.pubkey!.slice(0, 12)}… · sponsor ${s.liquidity.sponsorTx ?? "-"} · funding ${s.liquidity.fundingTx ?? "-"}`);
  return { name, browser, popup, status, pubkey: s.pubkey!.replace(/^0x/, ""), closed: false };
}

const results: Record<string, unknown> = {};
let ok = false;
const sharers: Sharer[] = [];
try {
  // LIVE_ONLY=B: start just one browser and fetch through it (a payment-path probe, no failover).
  const only = process.env.LIVE_ONLY;
  const all: [string, string][] = [["A", "live-profile"], ["B", "live-profile-2"]];
  sharers.push(...(await Promise.all(all.filter(([n]) => !only || n === only).map(([n, d]) => start(n, d)))));
  if (only) {
    const t = Date.now();
    const r = await fetch(`${GATEWAY}/api/localview/fetch`, { method: "POST", headers: { "Content-Type": "application/json" }, body: JSON.stringify({ url: URL_, country: "IN" }) });
    const j = (await r.json()) as any;
    log("probe", r.status, JSON.stringify({ bytes: j.bytes, complete: j.complete, sharer: j.sharer, legs: j.legs?.map((l: any) => [l.sharer, l.bytes, l.outcome]), payments: j.payments?.length }));
    await sleep(10_000);
    log("ticks paid", (await sharers[0]!.status()).ticksPaid, "in", Date.now() - t, "ms");
    throw new Error("probe done");
  }
  // Both must be routable in the same country before the download starts.
  let country = "";
  for (let i = 0; ; i++) {
    const net = (await (await fetch(`${GATEWAY}/api/network`)).json()) as { sharers: { country: string; client: string; liquidity: string }[] };
    const ready = net.sharers.filter((x) => x.client === "browser" && x.liquidity === "ready");
    if (ready.length >= 2 && ready[0]!.country === ready[1]!.country) { country = ready[0]!.country; break; }
    if (i > 40) throw new Error(`gateway lists ${ready.length} ready browser sharers`);
    await sleep(3000);
  }
  log(`both browsers routable in ${country}; fetching ${URL_}`);

  const t = Date.now();
  const pending = fetch(`${GATEWAY}/api/localview/fetch`, { method: "POST", headers: { "Content-Type": "application/json" }, body: JSON.stringify({ url: URL_, country }) })
    .then(async (r) => ({ status: r.status, json: (await r.json()) as any }));
  let settled = false;
  void pending.finally(() => { settled = true; });
  let killed: Sharer | null = null;
  while (!killed && !settled && Date.now() - t < 40_000) {
    for (const s of sharers) {
      const job = (await s.status()).jobs.find((j) => j.startedAt >= t - 2_000 && j.outcome === null);
      if (job && job.bytes >= KILL_AT && Date.now() - job.startedAt >= KILL_AFTER_MS) {
        log(`${s.name} is carrying the download (${job.bytes} bytes so far): shutting that browser down`);
        killed = s;
        s.closed = true;
        await s.browser.close();
        break;
      }
    }
    await sleep(150);
  }
  if (!killed) log("neither browser carried the download past the kill point (another sharer may have been chosen, or it finished first)");
  const r = await pending;
  const j = r.json;
  log("fetch", r.status, JSON.stringify({ bytes: j.bytes, complete: j.complete, ms: Date.now() - t, legs: j.legs, payments: j.payments?.length, error: j.message }));
  results.fetch = { status: r.status, bytes: j.bytes, complete: j.complete, legs: j.legs, totalMs: j.timing?.totalMs };
  results.killed = killed?.name ?? null;

  // Both sharers paid over Fiber during the run (public receipts).
  await sleep(15_000);
  const rec = (await (await fetch(`${GATEWAY}/api/live/receipts?limit=5000`)).json()) as { receipts: { sharer: string; settledAt: number; amount: string }[] };
  const paid = Object.fromEntries(sharers.map((s) => [s.name, rec.receipts.filter((x) => x.sharer.replace(/^0x/, "") === s.pubkey && x.settledAt >= t).length]));
  log("payments during the run", JSON.stringify(paid));
  results.paymentsDuringRun = paid;
  // Every sharer that relayed a full MiB is owed at least one tick. A sharer killed before its first
  // MiB is owed nothing (the gateway pays per whole MiB, and prepaid ticks are counted separately).
  const owed = sharers.filter((s) => (j.legs ?? []).some((l: any) => s.pubkey.startsWith(String(l.sharer).split("…")[0]) && l.bytes >= 1024 * 1024));
  ok = r.status === 200 && j.complete === true && (j.legs?.length ?? 0) >= 2 && owed.every((s) => (paid[s.name] ?? 0) > 0);
} catch (err) {
  results.error = (err as Error).message;
  log("FAILED", (err as Error).message);
} finally {
  for (const s of sharers) {
    // Automated runs stay out of the pilot numbers.
    await fetch(`${GATEWAY}/api/admin/sharers/${s.pubkey}/cohort`, { method: "POST", headers: { Authorization: `Bearer ${admin}`, "Content-Type": "application/json" }, body: JSON.stringify({ cohort: "test" }) }).catch(() => {});
    if (!s.closed) await s.browser.close().catch(() => {});
  }
}
log("RESULT", JSON.stringify(results, null, 1));
process.exit(ok ? 0 : 1);
