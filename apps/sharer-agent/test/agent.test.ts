import { test } from "node:test";
import assert from "node:assert/strict";
import { resolvePublic, RelayRefused, type Resolver } from "../src/relay.ts";
import { AgentStore, DEFAULT_SETTINGS, localDay, localHour } from "../src/store.ts";
import { loadConfig } from "../src/config.ts";

const fakeDns = (table: Record<string, string[]>): Resolver => async (host) => {
  const addrs = table[host];
  if (!addrs) throw Object.assign(new Error("not found"), { code: "ENOTFOUND" });
  return addrs.map((address) => ({ address, family: address.includes(":") ? 6 : 4 }));
};

test("relay only connects to public addresses", async () => {
  const dns = fakeDns({
    "shop.example": ["93.184.216.34"],
    "router.example": ["192.168.1.1"],
    "loop.example": ["127.0.0.1"],
    "meta.example": ["169.254.169.254"],
    "rebind.example": ["93.184.216.34", "10.0.0.5"],
    "v6.example": ["2606:2800:220:1::1"],
    "v6local.example": ["fd00::1"],
    "mapped.example": ["::ffff:10.0.0.1"],
  });
  assert.equal(await resolvePublic("shop.example", dns), "93.184.216.34");
  assert.equal(await resolvePublic("SHOP.example.", dns), "93.184.216.34", "normalized");
  assert.equal(await resolvePublic("v6.example", dns), "2606:2800:220:1::1");
  for (const h of ["router.example", "loop.example", "meta.example", "rebind.example", "v6local.example", "mapped.example"]) {
    await assert.rejects(resolvePublic(h, dns), RelayRefused, h);
  }
  await assert.rejects(resolvePublic("1.2.3.4", dns), /IP destinations/);
  await assert.rejects(resolvePublic("missing.example", dns), /DNS lookup failed/);
});

test("store: settings, usage per day, earnings totals", () => {
  const store = new AgentStore(":memory:");
  assert.deepEqual(store.settings("Africa/Lagos"), { ...DEFAULT_SETTINGS, timezone: "Africa/Lagos" });
  store.saveSettings({ ...DEFAULT_SETTINGS, dailyCapBytes: 10, allowedHours: [9, 10], timezone: "UTC" });
  assert.equal(store.settings("UTC").dailyCapBytes, 10);
  assert.throws(() => store.saveSettings({ ...DEFAULT_SETTINGS, maxStreams: 0 }));

  assert.equal(store.enabled, true);
  store.enabled = false;
  assert.equal(store.enabled, false);

  store.addUsage("2026-12-17", 5);
  store.addUsage("2026-12-17", 7);
  assert.equal(store.usage("2026-12-17"), 12);

  store.invoiceIssued({ paymentHash: "0x01", sessionId: "s", seq: 1, amount: 1_000_000n, invoice: "fibt1" });
  store.invoiceIssued({ paymentHash: "0x02", sessionId: "s", seq: 2, amount: 1_000_000n, invoice: "fibt2" });
  store.invoicePaid("0x01");
  store.invoicePaid("0x01");
  store.invoiceExpired("0x02");
  assert.deepEqual(store.totals(), { paidTicks: 1, earned: 1_000_000n });
});

test("local day and hour follow the sharer's timezone", () => {
  const t = new Date("2026-12-17T23:30:00Z");
  assert.equal(localDay("UTC", t), "2026-12-17");
  assert.equal(localDay("Africa/Lagos", t), "2026-12-18", "UTC+1 is already tomorrow");
  assert.equal(localHour("Africa/Lagos", t), 0);
  assert.equal(localHour("Asia/Kolkata", t), 5);
});

test("agent config derives the tunnel URL from the gateway URL", () => {
  assert.equal(loadConfig({ PERBYTE_GATEWAY_URL: "https://gw.perbyte.example" }).tunnelUrl, "wss://gw.perbyte.example/tunnel");
  assert.equal(loadConfig({ PERBYTE_GATEWAY_URL: "http://127.0.0.1:8080" }).tunnelUrl, "ws://127.0.0.1:8080/tunnel");
  assert.equal(loadConfig({ PERBYTE_COUNTRY: "ke" }).country, "KE");
});

test("store: pruning drops old history but keeps the all-time earnings total", () => {
  const store = new AgentStore(":memory:");
  const day = 86_400_000;
  const now = Date.UTC(2026, 5, 30);
  const old = now - 40 * day;
  const recent = now - 2 * day;
  for (const [i, t] of [old, old, recent].entries()) {
    const id = store.logOpen({ sessionId: "s", streamId: i, host: `h${i}.example`, port: 443, category: "ad_verification", buyerRef: "b" }, t);
    store.logClose(id, 100, "buyer closed", t + 1000);
    store.invoiceIssued({ paymentHash: `0x${i}`, sessionId: "s", seq: i + 1, amount: 1_000_000n, invoice: "inv" }, t);
    store.invoicePaid(`0x${i}`, t + 500);
  }
  store.invoiceIssued({ paymentHash: "0xopen", sessionId: "s", seq: 9, amount: 1_000_000n, invoice: "inv" }, old);
  const before = store.totals();

  assert.deepEqual(store.prune(30, now), { activity: 2, earnings: 2 });
  assert.equal(store.recentActivity().length, 1, "only the recent destination is still listed");
  assert.deepEqual(store.totals(), before, "all-time totals unchanged");
  assert.equal(store.totals(now - 7 * day).paidTicks, 1, "recent window only counts kept rows");
  assert.equal((store.recentEarnings() as unknown[]).length, 2, "open invoices are never pruned");
  assert.deepEqual(store.prune(30, now), { activity: 0, earnings: 0 }, "idempotent");
  assert.deepEqual(store.totals(), before);
});

test("agent config: the gateway's own origin may use the local API; hub address is validated", () => {
  const c = loadConfig({ PERBYTE_GATEWAY_URL: "https://perbyte.example.com" });
  assert.ok(c.ui.corsOrigins.includes("https://perbyte.example.com"));
  assert.equal(c.tunnelUrl, "wss://perbyte.example.com/tunnel");
  const hub = "/dns4/perbyte.example.com/tcp/8238/p2p/QmXen3eUHhywmutEzydCsW4hXBoeVmdET2FJvMX69XJ1Eo";
  assert.equal(loadConfig({ PERBYTE_HUB_ADDR: hub }).hubAddr, hub);
  assert.throws(() => loadConfig({ PERBYTE_HUB_ADDR: "perbyte.example.com:8238" }), /PERBYTE_HUB_ADDR/);
});

test("hub address survives Git Bash path conversion", () => {
  const hub = "/ip4/203.0.113.7/tcp/8238/p2p/QmXen3eUHhywmutEzydCsW4hXBoeVmdET2FJvMX69XJ1Eo";
  assert.equal(loadConfig({ PERBYTE_HUB_ADDR: `C:/Program Files/Git${hub}` }).hubAddr, hub);
  assert.equal(loadConfig({ PERBYTE_HUB_ADDR: `C:\\Program Files\\Git${hub.replace(/\//g, "\\")}` }).hubAddr, hub);
});
