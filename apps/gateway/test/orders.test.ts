// Non-custodial LocalView hold-invoice orders, sweeper, wallet funding limits, and feature flag tests.
import { test, after } from "node:test";
import assert from "node:assert/strict";
import crypto from "node:crypto";
import { Readable } from "node:stream";
import type { IncomingMessage } from "node:http";
import pino from "pino";
import type { Channel, FiberClient, Hash256 } from "@perbyte/fiber";
import { MIB, preimageMatches } from "@perbyte/protocol";
import { loadConfig } from "../src/config.ts";
import { startGateway, type Gateway } from "../src/gateway.ts";
import { loadConfig as loadAgentConfig } from "../../sharer-agent/src/config.ts";
import { AgentStore } from "../../sharer-agent/src/store.ts";
import { TunnelClient } from "../../sharer-agent/src/tunnel/client.ts";
import type { Fetcher } from "../../sharer-agent/src/relay.ts";
import { FakeFiberNetwork } from "./fake-fiber.ts";

const log = pino({ level: process.env.TEST_LOG ?? "silent" });
const ADMIN = "test-admin-token-0123456789";
const cleanups: (() => unknown)[] = [];
after(async () => { for (const c of cleanups.reverse()) await c(); });

async function until<T>(fn: () => T | Promise<T>, label: string, timeoutMs = 10_000): Promise<NonNullable<T>> {
  const end = Date.now() + timeoutMs;
  for (;;) {
    const v = await fn();
    if (v) return v as NonNullable<T>;
    if (Date.now() > end) throw new Error(`timed out waiting for ${label}`);
    await new Promise((r) => setTimeout(r, 20));
  }
}

function fakeGeo(country = "NG", org = "AS29465 MTN Nigeria") {
  return (async () => new Response(JSON.stringify({ country, org, city: "Lagos" }), { headers: { "Content-Type": "application/json" } })) as unknown as typeof fetch;
}

class FakeHub {
  readonly pubkey = "02" + "ab".repeat(32);
  readonly accepted: { temporary_channel_id: string; funding_amount: string }[] = [];
  node() {
    return {
      nodeInfo: async () => ({ pubkey: this.pubkey }) as never,
      listPeers: async () => [],
      listChannels: async () => [] as Channel[],
      openChannel: async () => ({ temporary_channel_id: "0x" + "11".repeat(32) }) as never,
      acceptChannel: async (p: { temporary_channel_id: string; funding_amount: string }) => {
        this.accepted.push(p);
        return { channel_id: "0x" + "22".repeat(32) } as never;
      },
    };
  }
}

const SAMPLE_LOCK = {
  code_hash: "0x9bd7e06f3ecf4be0f2fcd2188b23f1b9fcc88e5d4b65a8637b17723bbda3cce8" as const,
  hash_type: "type" as const,
  args: "0x" + "aa".repeat(20),
};

async function setup(opts: {
  env?: Record<string, string>;
  fetcher?: Fetcher;
  hub?: FakeHub;
  sponsor?: { sent: bigint[] } | null;
  orderSweepIntervalMs?: number;
  orderInvoiceExpiryS?: number;
} = {}) {
  const fiber = new FakeFiberNetwork();
  const gatewayNode = fiber.node("gateway");
  const sharerNode = fiber.node("sharer");
  const buyerNode = fiber.node("buyer");
  const hub = opts.hub ?? new FakeHub();
  const config = loadConfig({
    PERBYTE_ENV: "test",
    PERBYTE_API_PORT: "0",
    PERBYTE_PROXY_PORT: "0",
    PERBYTE_DB: ":memory:",
    PERBYTE_CUTOFF_MS: "800",
    PERBYTE_PREPAY_TICKS: "2",
    PERBYTE_ADMIN_TOKEN: ADMIN,
    PERBYTE_GEOIP_URL: "http://geo.test/{ip}",
    PERBYTE_HUB_WSS_ADDR: "/dns4/fiber.test/tcp/443/wss/p2p/QmHub",
    PERBYTE_BUYER_WALLET: "1",
    PERBYTE_LOCALVIEW_MAX_BYTES: String(4 * MIB),
    ...opts.env,
  });
  const sponsorImpl = opts.sponsor
    ? {
      send: async (_lock: unknown, amount: bigint) => {
        opts.sponsor!.sent.push(amount);
        return "0x" + crypto.randomBytes(32).toString("hex");
      },
      waitCommitted: async () => {},
    }
    : null;
  const gw: Gateway = await startGateway(config, gatewayNode as unknown as FiberClient, log, {
    paymaster: { paymentTimeoutMs: 2_000 },
    exitLookup: fakeGeo("NG"),
    hub: hub.node() as never,
    sponsor: sponsorImpl,
    localviewSettleMs: 1_500,
    orderSweepIntervalMs: opts.orderSweepIntervalMs,
    orderInvoiceExpiryS: opts.orderInvoiceExpiryS,
  });
  cleanups.push(() => gw.close());
  const api = `http://127.0.0.1:${gw.apiPort}`;
  const call = async (method: string, path: string, body?: unknown, headers: Record<string, string> = {}) => {
    const res = await fetch(api + path, {
      method,
      headers: { "Content-Type": "application/json", ...headers },
      body: body === undefined ? undefined : JSON.stringify(body),
    });
    const text = await res.text();
    let json: any = null;
    try { json = JSON.parse(text); } catch { json = text; }
    return { status: res.status, json, headers: res.headers };
  };

  const reg = await call("POST", "/api/sharers/register", { fiberPubkey: sharerNode.pubkey, country: "ng" });
  const agentConfig = loadAgentConfig({ PERBYTE_GATEWAY_URL: api, PERBYTE_AGENT_DB: ":memory:", PERBYTE_COUNTRY: "NG", PERBYTE_TIMEZONE: "UTC" });
  const store = new AgentStore(":memory:");
  const tunnel = new TunnelClient(
    agentConfig,
    { fiberPubkey: sharerNode.pubkey, token: reg.json.token },
    sharerNode as unknown as FiberClient,
    store,
    () => store.settings("UTC"),
    log,
    undefined,
    opts.fetcher,
  );
  tunnel.start();
  cleanups.push(() => tunnel.stop());
  await until(() => tunnel.state === "connected" && gw.tunnels.list().length === 1, "agent connected");
  await until(() => gw.tunnels.list()[0]!.exit, "exit verified");
  return { fiber, gatewayNode, buyerNode, hub, gw, api, call, tunnel };
}

function pageOfSize(targetBytes: number): Buffer {
  const head = `<!doctype html><html lang="en-NG"><head><title>LocalView Wallet Test</title></head><body><p>Price ₦5,000</p>`;
  const tail = `</body></html>`;
  const pad = Math.max(0, targetBytes - Buffer.byteLength(head) - Buffer.byteLength(tail));
  return Buffer.from(head + "a".repeat(pad) + tail);
}

function staticFetcher(body: Buffer): Fetcher {
  return async (url) => ({
    status: 200,
    finalUrl: url,
    contentType: "text/html; charset=utf-8",
    headers: {},
    body: Readable.from([body]) as unknown as IncomingMessage,
  });
}

test("hold-invoice order: lock 4 MiB and deliver 1.6 MiB -> 2 settled with preimages, 2 refunded", async () => {
  const body = pageOfSize(Math.floor(1.6 * MIB));
  const { call, gatewayNode, buyerNode, hub, tunnel } = await setup({ fetcher: staticFetcher(body) });

  // Order creates 4 hold invoices (maxBytes = 4 MiB).
  const created = await call("POST", "/api/localview/order", { url: "https://www.wikipedia.org/", countries: ["ng"] });
  assert.equal(created.status, 201, JSON.stringify(created.json));
  assert.equal(created.json.invoices.length, 4);
  assert.ok(created.json.orderId.startsWith("ord_"));
  assert.ok(created.json.expiresAt > Date.now());

  // Running before paying refuses with 409 and keeps the order open.
  const tooEarly = await call("POST", `/api/localview/order/${created.json.orderId}/run`);
  assert.equal(tooEarly.status, 409);
  assert.equal(tooEarly.json.error, "invoices_not_received");

  // Buyer wallet locks all 4 hold invoices using hub trampoline.
  for (const inv of created.json.invoices) {
    await buyerNode.sendPayment({ invoice: inv.invoice, trampoline_hops: [hub.pubkey] });
  }
  await until(async () => {
    const statuses = await Promise.all(created.json.invoices.map((i: { paymentHash: Hash256 }) => gatewayNode.getInvoice(i.paymentHash)));
    return statuses.every((s) => s.status === "Received");
  }, "all 4 hold invoices Received");

  // While held, buyer's payments are Inflight.
  for (const inv of created.json.invoices) {
    const pay = await buyerNode.getPayment(inv.paymentHash);
    assert.equal(pay.status, "Inflight");
    assert.equal(pay.payment_preimage, null);
  }

  // Run the order: 1.6 MiB delivered -> ceil(1.6) = 2 settled, 2 refunded.
  const ran = await call("POST", `/api/localview/order/${created.json.orderId}/run`);
  assert.equal(ran.status, 200, JSON.stringify(ran.json));
  assert.equal(ran.json.complete, true);
  assert.equal(ran.json.bytes, body.length);
  assert.equal(ran.json.billing.mode, "wallet");
  assert.equal(ran.json.ticks.length, 4);

  const settled = ran.json.ticks.filter((t: { status: string }) => t.status === "settled");
  const refunded = ran.json.ticks.filter((t: { status: string }) => t.status === "refunded");
  assert.equal(settled.length, 2, "exactly 2 MiB settled");
  assert.equal(refunded.length, 2, "remaining 2 MiB refunded");

  for (const t of settled) {
    assert.ok(t.preimage, "settled tick includes preimage");
    assert.equal(await preimageMatches(t.preimage, t.paymentHash), true, "sha256(preimage) == paymentHash");
    assert.equal((await gatewayNode.getInvoice(t.paymentHash)).status, "Paid");
    const pay = await buyerNode.getPayment(t.paymentHash);
    assert.equal(pay.status, "Success");
    assert.equal(pay.payment_preimage, t.preimage, "buyer learns preimage upon settlement");
  }
  for (const t of refunded) {
    assert.equal(t.preimage, undefined);
    assert.equal((await gatewayNode.getInvoice(t.paymentHash)).status, "Cancelled");
    const pay = await buyerNode.getPayment(t.paymentHash);
    assert.equal(pay.status, "Failed");
  }

  // Sharer was still paid per MiB by the paymaster.
  await until(() => tunnel.session!.ledger.ticksPaid >= 2, "sharer paid 2 ticks");
});

test("hold-invoice order: sharer failure refunds all 4 locked MiB", async () => {
  const failingFetcher: Fetcher = async () => {
    throw new Error("upstream connection reset");
  };
  const { call, gatewayNode, buyerNode, hub } = await setup({ fetcher: failingFetcher });

  const created = await call("POST", "/api/localview/order", { url: "https://www.wikipedia.org/", countries: ["NG"] });
  assert.equal(created.status, 201);
  assert.equal(created.json.invoices.length, 4);

  for (const inv of created.json.invoices) {
    await buyerNode.sendPayment({ invoice: inv.invoice, trampoline_hops: [hub.pubkey] });
  }
  await until(async () => {
    const statuses = await Promise.all(created.json.invoices.map((i: { paymentHash: Hash256 }) => gatewayNode.getInvoice(i.paymentHash)));
    return statuses.every((s) => s.status === "Received");
  }, "all 4 invoices held");

  const ran = await call("POST", `/api/localview/order/${created.json.orderId}/run`);
  assert.equal(ran.status, 200, JSON.stringify(ran.json));
  assert.equal(ran.json.results[0].ok, false);
  assert.equal(ran.json.ticks.length, 4);
  assert.ok(ran.json.ticks.every((t: { status: string }) => t.status === "refunded"), "every locked MiB refunded");

  for (const inv of created.json.invoices) {
    assert.equal((await gatewayNode.getInvoice(inv.paymentHash)).status, "Cancelled");
    assert.equal((await buyerNode.getPayment(inv.paymentHash)).status, "Failed");
  }
});

test("hold-invoice order: unrun order has all 4 held invoices cancelled by the sweeper", async () => {
  const { call, gatewayNode, buyerNode, hub } = await setup({
    fetcher: staticFetcher(pageOfSize(1024)),
    env: { PERBYTE_BUYER_WALLET_SWEEP_MS: "150" },
    orderSweepIntervalMs: 30,
  });

  const created = await call("POST", "/api/localview/order", { url: "https://www.wikipedia.org/", countries: ["NG"] });
  assert.equal(created.status, 201);
  for (const inv of created.json.invoices) {
    await buyerNode.sendPayment({ invoice: inv.invoice, trampoline_hops: [hub.pubkey] });
  }
  await until(async () => {
    const statuses = await Promise.all(created.json.invoices.map((i: { paymentHash: Hash256 }) => gatewayNode.getInvoice(i.paymentHash)));
    return statuses.every((s) => s.status === "Received");
  }, "invoices received before sweep");

  // Never call /run — the sweeper must cancel every held invoice promptly.
  await until(async () => {
    const statuses = await Promise.all(created.json.invoices.map((i: { paymentHash: Hash256 }) => gatewayNode.getInvoice(i.paymentHash)));
    return statuses.every((s) => s.status === "Cancelled");
  }, "sweeper cancelled all 4 invoices", 4_000);

  for (const inv of created.json.invoices) {
    assert.equal((await buyerNode.getPayment(inv.paymentHash)).status, "Failed");
  }
  const late = await call("POST", `/api/localview/order/${created.json.orderId}/run`);
  assert.equal(late.status, 409);
});

test("PERBYTE_BUYER_WALLET off: wallet endpoints return 404 and sandbox behaves identically", async () => {
  const { call } = await setup({
    env: { PERBYTE_BUYER_WALLET: "0" },
    fetcher: staticFetcher(pageOfSize(2048)),
  });

  const net = await call("GET", "/api/network");
  assert.equal(net.status, 200);
  assert.equal(net.json.buyerWallet.enabled, false);
  assert.ok(net.json.hubPubkey, "hubPubkey is exposed when hub is configured");

  const countries = await call("GET", "/api/localview/countries");
  assert.equal(countries.status, 200);
  assert.equal(countries.json.buyerWallet.enabled, false);

  assert.equal((await call("POST", "/api/localview/order", { url: "https://www.wikipedia.org/", countries: ["NG"] })).status, 404);
  assert.equal((await call("POST", "/api/localview/order/ord_missing/run")).status, 404);
  assert.equal((await call("POST", "/api/wallet/fund", { lock: SAMPLE_LOCK })).status, 404);
  assert.equal((await call("POST", "/api/wallet/accept", { temporaryChannelId: "0x" + "11".repeat(32) })).status, 404);

  // Regular sandbox fetch still works unchanged.
  const sandbox = await call("POST", "/api/localview/fetch", { url: "https://www.wikipedia.org/", country: "NG" });
  assert.equal(sandbox.status, 200);
  assert.equal(sandbox.json.billing.mode, "sandbox");
});

test("hold-invoice orders: sandbox host limit, order rate limit, testnet wallet funding caps & hub accept", async () => {
  const sponsor = { sent: [] as bigint[] };
  const hub = new FakeHub();
  const { call } = await setup({
    env: {
      PERBYTE_TRUST_PROXY: "1",
      PERBYTE_BUYER_WALLET_ORDERS_PER_HOUR: "2",
      PERBYTE_BUYER_WALLET_FUND_CKB: "500",
      PERBYTE_BUYER_WALLET_DAILY_CAP: "2",
    },
    fetcher: staticFetcher(pageOfSize(2048)),
    hub,
    sponsor,
  });

  // Mainnet guard in config.
  assert.throws(() => loadConfig({ PERBYTE_BUYER_WALLET: "1", PERBYTE_FIBER_CURRENCY: "Fibb" }), /testnet only/i);

  // Non-sandbox host refused.
  const off = await call("POST", "/api/localview/order", { url: "https://private.example.org/", countries: ["NG"] });
  assert.equal(off.status, 403);
  assert.equal(off.json.error, "host_not_in_sandbox");

  // Per-visitor order rate limit (2 per hour).
  assert.equal((await call("POST", "/api/localview/order", { url: "https://www.wikipedia.org/", countries: ["NG"] }, { "x-forwarded-for": "10.0.0.1" })).status, 201);
  assert.equal((await call("POST", "/api/localview/order", { url: "https://www.wikipedia.org/", countries: ["NG"] }, { "x-forwarded-for": "10.0.0.1" })).status, 201);
  const limited = await call("POST", "/api/localview/order", { url: "https://www.wikipedia.org/", countries: ["NG"] }, { "x-forwarded-for": "10.0.0.1" });
  assert.equal(limited.status, 429);
  assert.equal(limited.json.error, "rate_limited");

  // Wallet funding: 1 per visitor per day, global cap of 2 per day.
  const f1 = await call("POST", "/api/wallet/fund", { lock: SAMPLE_LOCK }, { "x-forwarded-for": "20.0.0.1" });
  assert.equal(f1.status, 201, JSON.stringify(f1.json));
  assert.equal(f1.json.amount, String(500n * 100_000_000n));
  const f1Again = await call("POST", "/api/wallet/fund", { lock: SAMPLE_LOCK }, { "x-forwarded-for": "20.0.0.1" });
  assert.equal(f1Again.status, 429);
  assert.equal(f1Again.json.error, "visitor_limit");

  const f2 = await call("POST", "/api/wallet/fund", { lock: SAMPLE_LOCK }, { "x-forwarded-for": "20.0.0.2" });
  assert.equal(f2.status, 201);
  const f3 = await call("POST", "/api/wallet/fund", { lock: SAMPLE_LOCK }, { "x-forwarded-for": "20.0.0.3" });
  assert.equal(f3.status, 429);
  assert.equal(f3.json.error, "daily_cap");
  assert.equal(sponsor.sent.length, 2);

  // Hub manual accept endpoint works.
  const acc = await call("POST", "/api/wallet/accept", { temporaryChannelId: "0x" + "55".repeat(32) });
  assert.equal(acc.status, 200, JSON.stringify(acc.json));
  assert.equal(hub.accepted.length, 1);
  assert.equal(hub.accepted[0]!.temporary_channel_id, "0x" + "55".repeat(32));
});
