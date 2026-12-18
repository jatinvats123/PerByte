// The extension's long-lived runtime (an offscreen document, so it survives the service worker
// going idle): the Fiber node, the hub connection and the sharer tunnel all live here.
import { FiberHost } from "./fiber-host.ts";
import { BrowserSharer } from "./sharer.ts";
import { Store } from "./store.ts";
import { DEFAULT_CKB_RPC, type Request, type Status } from "./shared.ts";
import { privateHostReason } from "./dns.ts";
import { RULEBOOK_CELL_CKB, encodeRulebook, rulebookFor } from "@perbyte/protocol/rulebook";
import { bytesToHex } from "@perbyte/protocol/bytes";

const store = new Store();
const logs: string[] = [];
let phase: Status["phase"] = "booting";
let detail: string | null = null;
let node: FiberHost | null = null;
let sharer: BrowserSharer | null = null;
let hubAddr: string | null = null;
let hubConnected = false;
let onchain: bigint | null = null;
let channel: Status["channel"] = null;

const log = (s: string) => {
  logs.unshift(`${new Date().toLocaleTimeString()}  ${s}`);
  logs.length = Math.min(logs.length, 60);
  changed();
};

let pushTimer: ReturnType<typeof setTimeout> | null = null;
function changed() {
  if (pushTimer) return;
  pushTimer = setTimeout(() => {
    pushTimer = null;
    chrome.runtime.sendMessage({ target: "popup", type: "status", status: status() }).catch(() => {});
  }, 250);
}

function status(): Status {
  const s = sharer?.session;
  const p = sharer && sharer.phase !== "off" ? sharer.phase : phase;
  return {
    phase: store.settings.enabled ? p : node ? "off" : phase,
    detail: sharer?.detail ?? detail,
    settings: store.settings,
    pubkey: node?.pubkey || null,
    address: node?.address || null,
    onchainCkb: onchain === null ? null : (Number(onchain) / 1e8).toFixed(2),
    hub: { connected: hubConnected, addr: hubAddr },
    liquidity: sharer?.liquidity ?? { state: null, detail: null, sponsorTx: null, fundingTx: null },
    channel,
    paused: s ? s.reason !== null : true,
    pauseReason: s?.reason ?? null,
    session: s ? { id: s.id, pricePerTickShannons: s.terms.pricePerTick, tickBytes: s.terms.tickBytes } : null,
    ticksPaid: s?.ledger.ticksPaid ?? 0,
    earnedShannons: store.earned().toString(),
    bytesServedSession: s?.ledger.bytesServed ?? 0,
    todayBytes: store.todayBytes(),
    totalBytes: store.totalBytes(),
    lastPaymentMs: s?.lastPaymentMs ?? null,
    jobs: store.recentJobs(),
    rulebook,
    log: logs,
  };
}

async function refreshNetwork() {
  if (!node) return;
  try {
    const res = await fetch(new URL("/api/network", store.settings.gatewayUrl), { cache: "no-store" });
    const j = (await res.json()) as { hubWss?: string | null };
    hubAddr = j.hubWss ?? null;
  } catch {
    // gateway unreachable; the tunnel's own retry reports it
  }
  if (hubAddr) {
    const peerId = /\/p2p\/(\w+)/.exec(hubAddr)?.[1];
    try {
      const peers = (await node.fiber.listPeers()) as unknown as { peers: { pubkey: string; address: string }[] };
      hubConnected = peers.peers.some((p) => (peerId ? String(p.address).includes(peerId) : true));
      if (!hubConnected) {
        await node.connectHub(hubAddr, null);
        log("connecting to the Fiber hub");
      }
    } catch (err) {
      log(`hub check failed: ${(err as Error).message ?? err}`);
    }
  }
  try {
    const chans = await node.channels();
    const best = chans.find((c) => c.state.state_name === "ChannelReady") ?? chans.find((c) => c.state.state_name !== "Closed") ?? null;
    channel = best ? { state: best.state.state_name, localShannons: BigInt(best.local_balance).toString(), remoteShannons: BigInt(best.remote_balance).toString(), channelId: best.channel_id } : null;
  } catch {
    // node busy
  }
  onchain = await node.onchainShannons();
  await syncRulebook();
  changed();
}

// ── Rulebook cell: the sharer's limits on chain, which the gateway reads and must obey ──
let rulebook: Status["rulebook"] = { state: "waiting", outPoint: null, txHash: null, detail: "published once your channel is ready" };
let settingsChangedAt = 0;
let lastLookup = 0;
let publishing: { txHash: string; at: number; data: string } | null = null;
let publishedData: string | null = null;

async function syncRulebook() {
  if (!node?.pubkey || !sharer) return;
  // Publish only once the channel is open, so this never races fnn spending the same cells to fund it.
  if (sharer.liquidity.state !== "ready") return;
  const now = Date.now();
  const want = bytesToHex(encodeRulebook(rulebookFor(node.pubkey, store.settings)));
  if (publishing && now - publishing.at > 5 * 60_000) publishing = null;
  // Re-read the chain every minute, or every 10 s while a publish is pending.
  if (publishedData === want && !publishing && now - lastLookup < 60_000) return;
  lastLookup = now;
  let cells;
  try {
    cells = await node.rulebookCells();
  } catch (err) {
    rulebook = { ...rulebook, state: "error", detail: `chain lookup failed: ${(err as Error).message ?? err}` };
    return;
  }
  const current = cells[0];
  if (current && current.data.toLowerCase() === want.toLowerCase()) {
    if (publishing) log(`rules published on CKB (${current.outPoint.slice(0, 12)}…)`);
    publishing = null;
    publishedData = want;
    rulebook = { state: "published", outPoint: current.outPoint, txHash: current.outPoint.split(":")[0]!, detail: null };
    return;
  }
  publishedData = null;
  if (publishing) { rulebook = { state: "publishing", outPoint: null, txHash: publishing.txHash, detail: "waiting for the block" }; return; }
  if (now - settingsChangedAt < 15_000) { rulebook = { ...rulebook, state: "waiting", detail: "settings just changed; publishing shortly" }; return; }
  const available = (onchain ?? 0n) + cells.reduce((n, c) => n + c.capacity, 0n);
  const needed = BigInt(RULEBOOK_CELL_CKB) * 100_000_000n + 100_000n;
  if (available < needed) {
    rulebook = { state: "needs_ckb", outPoint: current?.outPoint ?? null, txHash: null, detail: `needs ${RULEBOOK_CELL_CKB} CKB on chain (you have ${(Number(available) / 1e8).toFixed(2)})` };
    return;
  }
  try {
    const txHash = await node.publishRulebook(want);
    publishing = { txHash, at: now, data: want };
    rulebook = { state: "publishing", outPoint: null, txHash, detail: "waiting for the block" };
    log(`publishing your rules on CKB (tx ${txHash.slice(0, 12)}…)`);
  } catch (err) {
    rulebook = { ...rulebook, state: "error", detail: `could not publish: ${(err as Error).message ?? err}` };
    log(rulebook.detail!);
  }
}

async function boot() {
  phase = "node_starting";
  changed();
  try {
    node = new FiberHost(store.keys(), DEFAULT_CKB_RPC, log);
    await node.start();
  } catch (err) {
    phase = "error";
    detail = `Fiber node failed to start: ${(err as Error).message ?? err}`;
    log(detail);
    return;
  }
  phase = "node_ready";
  sharer = new BrowserSharer(node, store, (host) => privateHostReason(host), log, changed);
  await refreshNetwork();
  setInterval(() => void refreshNetwork(), 10_000);
  if (store.settings.enabled) sharer.start();
  changed();
}

chrome.runtime.onMessage.addListener((msg: Request, _sender, reply) => {
  if (msg?.target !== "offscreen") return false;
  switch (msg.type) {
    case "status":
      reply(status());
      return false;
    case "settings": {
      const wasEnabled = store.settings.enabled;
      const gatewayChanged = msg.patch.gatewayUrl !== undefined && msg.patch.gatewayUrl !== store.settings.gatewayUrl;
      store.updateSettings(msg.patch);
      if (["dailyCapMiB", "allowedHours", "timezone", "blockedCategories"].some((k) => k in msg.patch)) settingsChangedAt = Date.now();
      if (sharer) {
        if (gatewayChanged) { sharer.stop(); void refreshNetwork(); }
        if (store.settings.enabled && (!wasEnabled || gatewayChanged)) sharer.start();
        else if (!store.settings.enabled && wasEnabled) sharer.stop();
        else sharer.settingsChanged();
      }
      reply(status());
      return false;
    }
    case "cashout":
      if (!node) { reply({ error: "node not running" }); return false; }
      node.cashOut(msg.address).then(
        (ids) => { log(`closing ${ids.length} channel(s); funds go to ${msg.address.slice(0, 14)}…`); reply({ ok: true, channels: ids }); },
        (err: Error) => reply({ error: err.message ?? String(err) }),
      );
      return true;
    case "export_keys":
      reply({ keys: store.keys(), warning: "Anyone with these keys controls this sharer's funds." });
      return false;
  }
  return false;
});

void boot();
