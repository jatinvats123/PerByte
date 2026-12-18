// Popup: shows what the offscreen runtime is doing and edits the sharer's settings.
import { EXPLORER, type Settings, type Status } from "./shared.ts";

const $ = <T extends HTMLElement>(id: string) => document.getElementById(id) as T;
const mib = (b: number) => (b / 1048576).toFixed(b < 10 * 1048576 ? 2 : 0);
const size = (b: number) => (b < 1048576 ? `${(b / 1024).toFixed(b < 10240 ? 1 : 0)} KiB` : `${mib(b)} MiB`);
const ckb = (shannons: string | bigint) => (Number(BigInt(shannons)) / 1e8).toFixed(Number(BigInt(shannons)) < 1e8 ? 4 : 2);
const short = (s: string) => (s.length > 18 ? `${s.slice(0, 10)}…${s.slice(-6)}` : s);
const txLink = (h: string, label: string) => `<a href="${EXPLORER}/transaction/${h}" target="_blank" rel="noreferrer">${label}</a>`;
const esc = (s: string) => s.replace(/[&<>"]/g, (c) => ({ "&": "&amp;", "<": "&lt;", ">": "&gt;", '"': "&quot;" })[c]!);

let current: Status | null = null;
let formFilled = false;

function send<T>(msg: object): Promise<T> {
  return chrome.runtime.sendMessage({ target: "offscreen", ...msg }) as Promise<T>;
}

function step(name: string, state: "done" | "busy" | "fail" | "todo", text: string) {
  const li = document.querySelector<HTMLLIElement>(`[data-step=${name}]`)!;
  li.className = state === "todo" ? "" : state;
  li.querySelector("small")!.innerHTML = text;
}

let last: Status | null = null;

function render(s: Status) {
  last = s;
  current = s;
  const pill = $("pill");
  const liq = s.liquidity.state;
  const sharing = s.settings.enabled && s.phase === "connected" && liq === "ready" && !s.paused;
  pill.textContent = !s.settings.enabled ? "off" : sharing ? "earning" : s.phase === "connected" ? (s.pauseReason ?? liq ?? "connected") : s.phase.replace("_", " ");
  pill.className = `pill ${sharing ? "ok" : s.phase === "error" || s.phase === "rejected" || liq === "failed" ? "bad" : s.settings.enabled ? "warn" : ""}`;
  $<HTMLInputElement>("enabled").checked = s.settings.enabled;

  step("node", s.pubkey ? "done" : s.phase === "error" ? "fail" : "busy", s.pubkey ? `node ${short(s.pubkey)}` : esc(s.detail ?? "starting the WASM node…"));
  step("hub", s.hub.connected ? "done" : s.hub.addr ? "busy" : "todo", s.hub.connected ? "peer connection open (wss)" : s.hub.addr ? "dialing the hub…" : "waiting for the gateway to name its hub");
  const ch = s.channel;
  if (ch && ch.state === "ChannelReady") {
    step("channel", "done", `ready · ${ckb(ch.localShannons)} CKB on your side${s.liquidity.fundingTx ? " · " + txLink(s.liquidity.fundingTx, "funding tx") : ""}`);
  } else if (liq === "failed") {
    step("channel", "fail", esc(s.liquidity.detail ?? "channel setup failed"));
  } else if (liq && liq !== "ready") {
    const extra = s.liquidity.sponsorTx ? " · " + txLink(s.liquidity.sponsorTx, "deposit tx") : "";
    step("channel", "busy", `${esc(liq.replace("_", " "))}${s.liquidity.detail ? ": " + esc(s.liquidity.detail) : ""}${extra}`);
  } else if (s.phase === "connected" && !s.hub.addr) {
    step("channel", "todo", "this gateway pays without a hub channel (local development)");
  } else {
    step("channel", s.settings.enabled ? "busy" : "todo", s.settings.enabled ? "the hub opens it for you when you start sharing" : "opened by the hub, free, when you start");
  }
  const shareText = !s.settings.enabled ? "switched off" : s.phase !== "connected" ? esc(s.detail ?? s.phase) : s.paused ? `paused: ${s.pauseReason}` : `live · ${s.session ? ckb(BigInt(s.session.pricePerTickShannons)) : "?"} CKB per ${s.session ? mib(s.session.tickBytes) : "1"} MiB`;
  step("share", sharing ? "done" : s.settings.enabled ? "busy" : "todo", shareText);
  const rb = s.rulebook;
  const rulesText = rb.state === "published"
    ? `the gateway must obey them · ${txLink(rb.txHash!, "rules cell")}`
    : rb.state === "publishing" ? `publishing${rb.txHash ? " · " + txLink(rb.txHash, "tx") : ""}`
    : esc(rb.detail ?? rb.state.replace("_", " "));
  step("rules", rb.state === "published" ? "done" : rb.state === "error" || rb.state === "needs_ckb" ? "fail" : s.settings.enabled ? "busy" : "todo", rulesText);

  $("earned").textContent = ckb(s.earnedShannons);
  $("today").textContent = mib(s.todayBytes);
  $("cap").textContent = s.settings.dailyCapMiB ? `of ${s.settings.dailyCapMiB} MiB cap` : "MiB, no cap";
  $("ticks").textContent = String(s.ticksPaid);
  $("latency").textContent = s.lastPaymentMs !== null ? `last paid in ${s.lastPaymentMs} ms` : "this session";

  const jobs = $("jobs");
  jobs.innerHTML = s.jobs.length
    ? s.jobs.slice(0, 12).map((j) => `<li><span class="host">${esc(j.host)}</span><span class="meta">${size(j.bytes)} · ${esc(j.outcome ?? "running")}</span></li>`).join("")
    : `<li class="empty">No jobs yet.</li>`;

  $("address").textContent = s.address ?? "—";
  $("onchain").textContent = s.onchainCkb ?? "—";
  $("inchannel").textContent = ch ? ckb(ch.localShannons) : "—";
  $("fund-hint").innerHTML = s.channel ? "" : "No CKB needed: the operator sponsors the channel deposit on testnet. If sponsorship is off, claim testnet CKB for the address above at <a href=\"https://faucet.nervos.org/\" target=\"_blank\" rel=\"noreferrer\">faucet.nervos.org</a>.";
  $("pubkey").textContent = s.pubkey ? `node pubkey ${s.pubkey}` : "";
  $("log").textContent = s.log.join("\n");
  if (!formFilled) fillForms(s.settings);
}

function fillForms(st: Settings) {
  formFilled = true;
  const f = $<HTMLFormElement>("limits");
  (f.elements.namedItem("country") as HTMLInputElement).value = st.country;
  (f.elements.namedItem("dailyCapMiB") as HTMLInputElement).value = String(st.dailyCapMiB);
  (f.elements.namedItem("maxStreams") as HTMLInputElement).value = String(st.maxStreams);
  if (st.allowedHours.length) {
    (f.elements.namedItem("from") as HTMLInputElement).value = String(st.allowedHours[0]);
    (f.elements.namedItem("to") as HTMLInputElement).value = String(st.allowedHours[st.allowedHours.length - 1]! + 1);
  }
  f.querySelectorAll<HTMLInputElement>("input[name=block]").forEach((c) => { c.checked = st.blockedCategories.includes(c.value as never); });
  ($<HTMLFormElement>("advanced").elements.namedItem("gatewayUrl") as HTMLInputElement).value = st.gatewayUrl;
  ($<HTMLAnchorElement>("feedback")).href = `${st.gatewayUrl}/network?role=sharer#feedback`;
  ($<HTMLAnchorElement>("network")).href = `${st.gatewayUrl}/network`;
}

async function save(patch: Partial<Settings>) {
  render(await send<Status>({ type: "settings", patch }));
}

$<HTMLInputElement>("enabled").addEventListener("change", (e) => void save({ enabled: (e.target as HTMLInputElement).checked }));

$<HTMLFormElement>("limits").addEventListener("submit", (e) => {
  e.preventDefault();
  const f = e.target as HTMLFormElement;
  const val = (n: string) => (f.elements.namedItem(n) as HTMLInputElement).value;
  const from = val("from"), to = val("to");
  const hours: number[] = [];
  if (from !== "" && to !== "") {
    const a = Number(from), b = Number(to);
    for (let h = a; h !== b % 24 || hours.length === 0; h = (h + 1) % 24) { hours.push(h); if (hours.length >= 24) break; }
  }
  void save({
    country: val("country").toUpperCase(),
    dailyCapMiB: Math.max(0, Number(val("dailyCapMiB")) || 0),
    maxStreams: Math.min(16, Math.max(1, Number(val("maxStreams")) || 4)),
    allowedHours: hours,
    blockedCategories: [...f.querySelectorAll<HTMLInputElement>("input[name=block]:checked")].map((c) => c.value) as Settings["blockedCategories"],
  });
});

$<HTMLFormElement>("advanced").addEventListener("submit", (e) => {
  e.preventDefault();
  const url = ((e.target as HTMLFormElement).elements.namedItem("gatewayUrl") as HTMLInputElement).value.trim().replace(/\/$/, "");
  void save({ gatewayUrl: url });
});

$("cashout").addEventListener("click", async () => {
  const to = $<HTMLInputElement>("cashout-to").value.trim();
  const msg = $("cashout-msg");
  // This build runs on CKB testnet: a mainnet (ckb1…) address can't receive testnet funds.
  if (!/^ckt1[0-9a-z]{20,}$/.test(to)) { msg.textContent = "Enter a CKB testnet address (starts with ckt1…)."; return; }
  const ch = last?.channel;
  if (!ch || ch.state !== "ChannelReady") { msg.textContent = "There is no open payment channel to cash out."; return; }
  const ckb = (Number(BigInt(ch.localShannons)) / 1e8).toFixed(4);
  if (!confirm(`Send ${ckb} CKB from your payment channel to ${to.slice(0, 12)}…${to.slice(-6)}?\n\nSharing is switched off first, and the channel is closed. Switch sharing back on later to get a new channel.`)) return;
  msg.textContent = "Switching sharing off and closing the channel…";
  await save({ enabled: false });
  const r = await send<{ ok?: boolean; error?: string; channels?: string[] }>({ type: "cashout", address: to });
  if (r.error) { msg.textContent = `Failed: ${r.error}`; return; }
  msg.textContent = "";
  msg.append(`Closing ${r.channels?.length ?? 0} channel(s). ${ckb} CKB arrives once the close transaction confirms (usually a minute or two). `);
  const a = document.createElement("a");
  a.href = `https://testnet.explorer.nervos.org/address/${to}`;
  a.target = "_blank";
  a.rel = "noreferrer";
  a.textContent = "Watch your address";
  msg.append(a);
});

chrome.runtime.onMessage.addListener((m: { target?: string; type?: string; status?: Status }) => {
  if (m?.target === "popup" && m.type === "status" && m.status) render(m.status);
});

(async () => {
  await chrome.runtime.sendMessage({ target: "sw", type: "ensure" });
  for (let i = 0; i < 40; i++) {
    const s = await send<Status>({ type: "status" }).catch(() => null);
    if (s) { render(s); break; }
    await new Promise((r) => setTimeout(r, 150));
  }
  setInterval(() => void send<Status>({ type: "status" }).then((s) => s && render(s)).catch(() => {}), 2000);
})();
