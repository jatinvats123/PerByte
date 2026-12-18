// Live Withdraw on Fiber testnet: clicks "Withdraw my earnings" in browser sharer A's popup and
// waits for the cooperative close to land on CKB.
//   LIVE_GATEWAY=https://<domain> [WITHDRAW_TO=ckt1…] npx tsx apps/sharer-extension/e2e/withdraw.ts
// Without WITHDRAW_TO the balance goes to the extension node's own CKB address.
import fs from "node:fs";
import path from "node:path";
import { execFileSync } from "node:child_process";
import { fileURLToPath } from "node:url";
import puppeteer from "puppeteer-core";
import { ccc } from "@ckb-ccc/core";

const here = path.dirname(fileURLToPath(import.meta.url));
const GATEWAY = (process.env.LIVE_GATEWAY ?? "").replace(/\/$/, "");
if (!GATEWAY) throw new Error("set LIVE_GATEWAY");
const CHROME = process.env.CHROME ?? "C:/Program Files/Google/Chrome/Application/chrome.exe";
const CKB_RPC = process.env.CKB_RPC ?? "https://testnet.ckbapp.dev/";
const log = (...a: unknown[]) => console.log(`[${new Date().toISOString().slice(11, 19)}]`, ...a);
const sleep = (ms: number) => new Promise((r) => setTimeout(r, ms));
const rpc = async (method: string, params: unknown[]) => {
  const r = (await (await fetch(CKB_RPC, { method: "POST", headers: { "Content-Type": "application/json" }, body: JSON.stringify({ jsonrpc: "2.0", id: 1, method, params }) })).json()) as { result?: any; error?: { message: string } };
  if (r.error) throw new Error(`${method}: ${r.error.message}`);
  return r.result;
};

execFileSync(process.execPath, [path.join(here, "..", "build.mjs")], { env: { ...process.env, PERBYTE_GATEWAY_URL: GATEWAY }, stdio: "inherit" });
const profile = path.resolve(here, "../../../data/live-profile");
const browser = await puppeteer.launch({ executablePath: CHROME, headless: true, pipe: true, userDataDir: profile, enableExtensions: true, args: ["--no-first-run", "--no-default-browser-check"] });
const results: Record<string, unknown> = {};
let ok = false;
try {
  const installed = (await browser.installExtension(path.join(here, "..", "dist"))) as unknown;
  const id = typeof installed === "string" ? installed : (installed as { id: string }).id;
  const popup = await browser.newPage();
  popup.on("dialog", (d) => { log("confirm:", d.message().replace(/\n+/g, " ")); void d.accept(); });
  await popup.goto(`chrome-extension://${id}/popup.html`);
  type S = { settings?: { enabled: boolean }; liquidity?: { state: string | null; detail: string | null }; pubkey: string | null; address: string | null; channel: { state: string; localShannons: string } | null; earnedShannons: string; ticksPaid: number };
  let popupPage = popup;
  // The popup page can be detached while the extension restarts its offscreen node: reopen it.
  const status = async (): Promise<S> => {
    try {
      return (await popupPage.evaluate(() => chrome.runtime.sendMessage({ target: "offscreen", type: "status" }))) as S;
    } catch (err) {
      log("popup lost, reopening:", (err as Error).message.slice(0, 80));
      popupPage = await browser.newPage();
      popupPage.on("dialog", (d) => { log("confirm:", d.message().replace(/\n+/g, " ")); void d.accept(); });
      await popupPage.goto(`chrome-extension://${id}/popup.html`);
      await sleep(1000);
      return (await popupPage.evaluate(() => chrome.runtime.sendMessage({ target: "offscreen", type: "status" }))) as S;
    }
  };
  let s = await status();
  for (let i = 0; i < 120 && !s?.pubkey; i++) { await sleep(1000); s = await status(); }
  if (!s.settings?.enabled) await popupPage.evaluate(() => chrome.runtime.sendMessage({ target: "offscreen", type: "settings", patch: { enabled: true } }));
  // A new hub channel (sponsored open + confirmation) can take several minutes on testnet.
  let last = "";
  for (let i = 0; i < 1200 && !(s?.channel?.state === "ChannelReady" && s.liquidity?.state === "ready"); i++) {
    await sleep(1000);
    s = await status();
    const line = `liquidity=${s.liquidity?.state}${s.liquidity?.detail ? ` (${s.liquidity.detail})` : ""} channel=${s.channel?.state ?? "-"}`;
    if (line !== last) { log(line); last = line; }
    if (s.liquidity?.state === "failed") throw new Error(`channel setup failed: ${s.liquidity.detail}`);
  }
  // Let the channel go idle: closing the browser or the channel mid-update makes the hub force-close it.
  await sleep(60_000);
  s = await status();
  if (s.channel?.state !== "ChannelReady") throw new Error(`no ready channel (state ${s.channel?.state ?? "none"})`);
  const to = process.env.WITHDRAW_TO ?? s.address!;
  results.node = s.pubkey;
  results.to = to;
  results.channelBalanceCkb = Number(BigInt(s.channel.localShannons)) / 1e8;
  log(`node ${s.pubkey} channel balance ${results.channelBalanceCkb} CKB → ${to}`);
  const client = new ccc.ClientPublicTestnet();
  const script = (await ccc.Address.fromString(to, client)).script;
  const search = { script: { code_hash: script.codeHash, hash_type: script.hashType, args: script.args }, script_type: "lock" };
  const before = new Set(((await rpc("get_transactions", [search, "desc", "0x32"])).objects as { tx_hash: string }[]).map((o) => o.tx_hash));

  // Wait for the popup's own status poll so its "last" state knows about the channel.
  await sleep(3000);
  await popupPage.$$eval("details", (ds) => { for (const d of ds) if (d.querySelector("#cashout")) (d as HTMLDetailsElement).open = true; });
  await popupPage.$eval("#cashout-to", (el, v) => { (el as HTMLInputElement).value = v as string; }, to);
  await popupPage.click("#cashout");
  await sleep(2000);
  results.popupMessage = await popupPage.$eval("#cashout-msg", (el) => el.textContent);
  log("popup:", results.popupMessage);

  const t0 = Date.now();
  let closeTx: string | null = null;
  while (!closeTx && Date.now() - t0 < 10 * 60_000) {
    await sleep(5000);
    const objs = (await rpc("get_transactions", [search, "desc", "0x32"])).objects as { tx_hash: string }[];
    closeTx = objs.map((o) => o.tx_hash).find((h) => !before.has(h)) ?? null;
    s = await status();
    log(`channel ${s.channel?.state ?? "none"}; close tx ${closeTx ?? "not seen yet"}`);
  }
  if (!closeTx) throw new Error("no close transaction reached the address within 10 minutes");
  results.closeTx = closeTx;
  results.closeMs = Date.now() - t0;
  const tx = await rpc("get_transaction", [closeTx]);
  results.txStatus = tx.tx_status.status;
  const received = (tx.transaction.outputs as { capacity: string; lock: { args: string } }[]).filter((o) => o.lock.args === script.args).reduce((a, o) => a + BigInt(o.capacity), 0n);
  results.receivedCkb = Number(received) / 1e8;
  log(`close tx ${closeTx} (${results.txStatus}); ${results.receivedCkb} CKB to the address`);
  ok = true;
} catch (err) {
  results.error = (err as Error).message;
  log("FAILED", (err as Error).message);
} finally {
  await browser.close();
}
log("RESULT", JSON.stringify(results, null, 1));
process.exit(ok ? 0 : 1);
