// LocalView, fetch jobs, verified exits and browser-sharer liquidity, end to end in one process
// (real HTTP API and WebSocket tunnel; Fiber, the hub and IP lookups faked).
import { test, after } from "node:test";
import assert from "node:assert/strict";
import crypto from "node:crypto";
import { Readable } from "node:stream";
import type { IncomingMessage } from "node:http";
import pino from "pino";
import WebSocket from "ws";
import type { Channel, FiberClient } from "@perbyte/fiber";
import { MIB, PROTOCOL_VERSION, checkFetchUrl, encodeData, encodeMessage, parseGatewayMessage, preimageMatches } from "@perbyte/protocol";
import { loadConfig } from "../src/config.ts";
import { startGateway, type Gateway } from "../src/gateway.ts";
import { pageFacts } from "../src/localview.ts";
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

/** ipinfo-style lookup: every address is "in" whatever country the test says. */
function fakeGeo(country: string, org = "AS24560 Bharti Airtel Ltd.") {
  const calls: string[] = [];
  const impl = (async (url: string) => {
    calls.push(String(url));
    return new Response(JSON.stringify({ country, org, city: "Delhi" }), { headers: { "Content-Type": "application/json" } });
  }) as unknown as typeof fetch;
  return { impl, calls };
}

class FakeHub {
  readonly pubkey = "02" + "ab".repeat(32);
  readonly peers = new Set<string>();
  readonly channels: Channel[] = [];
  readonly opened: { pubkey: string; funding_amount: string; public?: boolean }[] = [];
  readyAfterMs = 30;
  /** Opens refused as fnn does before the peer's Init message arrives. */
  initFailures = 0;
  openAttempts = 0;
  node() {
    return {
      nodeInfo: async () => ({ pubkey: this.pubkey }) as never,
      listPeers: async () => [...this.peers].map((pubkey) => ({ pubkey, address: "/ip4/1.2.3.4/tcp/1" })),
      listChannels: async (p: { pubkey?: string } = {}) => this.channels.filter((c) => !p.pubkey || c.pubkey === p.pubkey),
      openChannel: async (p: { pubkey: string; funding_amount: string; public?: boolean }) => {
        this.openAttempts += 1;
        if (this.initFailures-- > 0) throw new Error(`hub-node.open_channel: Invalid parameter: Peer Pubkey(${p.pubkey})'s feature not found, waiting for peer to send Init message`);
        this.opened.push(p);
        const c = {
          channel_id: "0x" + crypto.randomBytes(32).toString("hex"), pubkey: p.pubkey, is_acceptor: false, is_public: false, is_one_way: false,
          state: { state_name: "NegotiatingFunding" }, local_balance: p.funding_amount, remote_balance: "0x0", offered_tlc_balance: "0x0", received_tlc_balance: "0x0",
          pending_tlcs: [], created_at: "0x0", enabled: true, tlc_expiry_delta: "0x5265c00", tlc_fee_proportional_millionths: "0x3e8", channel_outpoint: null,
        } as unknown as Channel;
        this.channels.push(c);
        setTimeout(() => {
          (c as { state: unknown }).state = { state_name: "ChannelReady" };
          (c as { channel_outpoint: unknown }).channel_outpoint = { tx_hash: "0x" + "cd".repeat(32), index: "0x0" };
        }, this.readyAfterMs);
        return { temporary_channel_id: "0x01" } as never;
      },
    };
  }
}

async function setup(opts: { geo?: ReturnType<typeof fakeGeo>; hub?: FakeHub; sponsor?: { sent: string[] } | null; env?: Record<string, string>; fetcher?: Fetcher; agent?: boolean } = {}) {
  const fiber = new FakeFiberNetwork();
  const gatewayNode = fiber.node("gateway");
  const sharerNode = fiber.node("sharer");
  const config = loadConfig({
    PERBYTE_ENV: "test", PERBYTE_API_PORT: "0", PERBYTE_PROXY_PORT: "0", PERBYTE_DB: ":memory:", PERBYTE_CUTOFF_MS: "800",
    PERBYTE_PREPAY_TICKS: "2", PERBYTE_ADMIN_TOKEN: ADMIN, PERBYTE_GEOIP_URL: "http://geo.test/{ip}",
    PERBYTE_SANDBOX_FETCHES_PER_DAY: "3", PERBYTE_HUB_WSS_ADDR: "/dns4/fiber.test/tcp/443/wss/p2p/QmHub",
    ...opts.env,
  });
  const sponsorImpl = opts.sponsor
    ? { send: async (_lock: unknown, amount: bigint) => { opts.sponsor!.sent.push(amount.toString()); return "0x" + "ee".repeat(32); }, waitCommitted: async () => {} }
    : null;
  const gw: Gateway = await startGateway(config, gatewayNode as unknown as FiberClient, log, {
    paymaster: { paymentTimeoutMs: 2_000 },
    exitLookup: (opts.geo ?? fakeGeo("NG", "AS29465 MTN Nigeria")).impl,
    hub: opts.hub?.node() as never,
    sponsor: sponsorImpl,
    liquidity: { pollMs: 20, peerWaitMs: 3_000, readyWaitMs: 5_000 },
    localviewSettleMs: 1_500,
  });
  cleanups.push(() => gw.close());
  const api = `http://127.0.0.1:${gw.apiPort}`;
  const call = async (method: string, path: string, body?: unknown, auth?: string) => {
    const res = await fetch(api + path, {
      method,
      headers: { "Content-Type": "application/json", ...(auth ? { Authorization: `Bearer ${auth}` } : {}) },
      body: body === undefined ? undefined : JSON.stringify(body),
    });
    const text = await res.text();
    let json: any = null;
    try { json = JSON.parse(text); } catch { json = text; }
    return { status: res.status, json, headers: res.headers };
  };

  let tunnel: TunnelClient | null = null;
  let store: AgentStore | null = null;
  if (opts.agent !== false) {
    const reg = await call("POST", "/api/sharers/register", { fiberPubkey: sharerNode.pubkey, country: "ng" });
    const agentConfig = loadAgentConfig({ PERBYTE_GATEWAY_URL: api, PERBYTE_AGENT_DB: ":memory:", PERBYTE_COUNTRY: "NG", PERBYTE_TIMEZONE: "UTC" });
    store = new AgentStore(":memory:");
    tunnel = new TunnelClient(agentConfig, { fiberPubkey: sharerNode.pubkey, token: reg.json.token }, sharerNode as unknown as FiberClient, store,
      () => store!.settings("UTC"), log, undefined, opts.fetcher);
    tunnel.start();
    cleanups.push(() => tunnel!.stop());
    await until(() => tunnel!.state === "connected" && gw.tunnels.list().length === 1, "agent connected");
    await until(() => gw.tunnels.list()[0]!.exit, "exit verified");
  }
  return { fiber, gw, api, call, tunnel, store };
}

/** A fetcher standing in for the real HTTPS request: serves `body` for any URL. */
function staticFetcher(body: Buffer, contentType = "text/html; charset=utf-8", seen: string[] = []): Fetcher {
  return async (url) => {
    seen.push(url);
    return { status: 200, finalUrl: url, contentType, headers: { "content-language": "en-IN" }, body: Readable.from([body]) as unknown as IncomingMessage };
  };
}

const PAGE = (extra = "") => Buffer.from(`<!doctype html><html lang="en-IN"><head><title>Pricing | Example</title></head><body><p>Plans from ₹149/month or ₹1,499/year.</p>${extra}</body></html>`);

test("fetch URL policy refuses anything but public https names", () => {
  assert.equal(checkFetchUrl("https://www.amazon.in/dp/123").ok, true);
  for (const bad of ["http://example.com/", "https://127.0.0.1/", "https://[::1]/", "https://192.168.1.1/admin", "https://router.local/", "https://localhost/",
    "https://user:pw@example.com/", "https://example.com:8443/", "ftp://example.com/", "not a url", "https://nas.home.arpa/"]) {
    assert.equal(checkFetchUrl(bad).ok, false, bad);
  }
});

test("page facts pick out title, language, prices and currency", () => {
  const f = pageFacts(PAGE().toString());
  assert.equal(f.title, "Pricing | Example");
  assert.equal(f.lang, "en-IN");
  assert.equal(f.currency, "INR");
  assert.ok(f.prices.includes("₹149"), f.prices.join("|"));
});

test("LocalView fetches through a home sharer, pays it per MiB and reports the checked exit", async () => {
  const seen: string[] = [];
  const big = PAGE("x".repeat(Math.floor(2.5 * MIB)));
  const { call, tunnel, gw, store: storeRef } = await setup({ geo: fakeGeo("NG", "AS29465 MTN Nigeria"), fetcher: staticFetcher(big, undefined, seen) });

  const countries = await call("GET", "/api/localview/countries");
  assert.equal(countries.status, 200);
  assert.deepEqual(countries.json.countries.map((c: { country: string }) => c.country), ["NG"]);
  assert.deepEqual(countries.json.countries[0].networks, ["MTN Nigeria"]);

  const r = await call("POST", "/api/localview/fetch", { url: "https://www.netflix.com/", country: "ng" });
  assert.equal(r.status, 200, JSON.stringify(r.json));
  assert.deepEqual(seen, ["https://www.netflix.com/"]);
  assert.equal(r.json.status, 200);
  assert.equal(r.json.bytes, big.length, "every byte came back");
  assert.equal(r.json.exit.country, "NG");
  assert.equal(r.json.exit.network, "MTN Nigeria");
  assert.equal(r.json.exit.verified, true);
  assert.equal(r.json.facts.currency, "INR");
  assert.equal(r.json.billing.mode, "sandbox");
  assert.equal(r.json.billing.sharerEarnedShannons, String(Math.ceil((big.length * 1_000_000) / MIB)));
  // 2.5 MiB = 3 ticks; the gateway paid them (some may be prepaid ahead) while the page loaded.
  assert.ok(r.json.payments.length >= 2, `payments shown: ${r.json.payments.length}`);
  await until(() => tunnel!.session!.ledger.ticksPaid >= 3, "sharer saw 3 ticks paid");

  // The preview is served sandboxed with its own CSP and a <base> pointing at the real page.
  const view = await fetch(`http://127.0.0.1:${gw.apiPort}${r.json.preview.path}`);
  const html = await view.text();
  assert.match(view.headers.get("content-security-policy") ?? "", /sandbox/);
  assert.match(view.headers.get("content-security-policy") ?? "", /default-src 'none'/);
  assert.match(html, /<base href="https:\/\/www\.netflix\.com\/">/);
  const raw = await fetch(`http://127.0.0.1:${gw.apiPort}${r.json.preview.rawPath}`);
  assert.match(raw.headers.get("content-type") ?? "", /text\/plain/);

  // The sharer's own activity log shows the job.
  const { store } = { store: storeRef! };
  assert.equal((store.recentActivity() as { host: string }[])[0]?.host, "www.netflix.com");
});

test("LocalView sandbox: fixed site list, daily limit, and errors for missing countries", async () => {
  const { call } = await setup({ fetcher: staticFetcher(PAGE()) });
  const off = await call("POST", "/api/localview/fetch", { url: "https://evil.example.net/", country: "NG" });
  assert.equal(off.status, 403);
  assert.equal(off.json.error, "host_not_in_sandbox");
  const nowhere = await call("POST", "/api/localview/fetch", { url: "https://www.wikipedia.org/", country: "JP" });
  assert.equal(nowhere.status, 503);
  assert.equal(nowhere.json.error, "no_sharer");
  const lan = await call("POST", "/api/localview/fetch", { url: "https://192.168.0.1/", country: "NG" });
  assert.equal(lan.status, 400);
  for (let i = 0; i < 3; i++) assert.equal((await call("POST", "/api/localview/fetch", { url: "https://www.wikipedia.org/", country: "NG" })).status, 200);
  const capped = await call("POST", "/api/localview/fetch", { url: "https://www.wikipedia.org/", country: "NG" });
  assert.equal(capped.status, 429);
  const usage = await call("GET", "/api/localview/usage");
  assert.equal(usage.json.fetches, 3);
});

test("a verified buyer's LocalView fetch is billed to its balance and limited to its allowlist", async () => {
  const { call, fiber } = await setup({ fetcher: staticFetcher(PAGE("y".repeat(MIB))) });
  const signup = await call("POST", "/api/buyers", {
    company: "Acme Pricing", website: "https://acme.example", contactName: "Test Buyer", contactEmail: "ops@acme.example", country: "SG",
    category: "price_monitoring", useCase: "Checking that our prices show correctly in Nigeria.", patterns: ["shop.acme.example"],
  });
  const key = (await call("POST", `/api/admin/buyers/${signup.json.id}/review`, { status: "approved" }, ADMIN)).json.apiKey as string;
  const broke = await call("POST", "/api/localview/fetch", { url: "https://shop.acme.example/p/1", country: "NG" }, key);
  assert.equal(broke.status, 402);
  const topup = await call("POST", "/api/buyer/topups", { amount: String(100n * 100_000_000n) }, key);
  fiber.payExternal(topup.json.invoice);
  await until(async () => (await call("GET", "/api/buyer/me", undefined, key)).json.balance !== "0", "top-up credited");
  const notAllowed = await call("POST", "/api/localview/fetch", { url: "https://www.wikipedia.org/", country: "NG" }, key);
  assert.equal(notAllowed.status, 403);
  const r = await call("POST", "/api/localview/fetch", { url: "https://shop.acme.example/p/1", country: "NG" }, key);
  assert.equal(r.status, 200, JSON.stringify(r.json));
  assert.equal(r.json.billing.mode, "buyer");
  // The meter bills by the byte, carrying fractions of a shannon; the quote rounds up, so they agree within 1 shannon.
  await until(async () => {
    const charged = 100n * 100_000_000n - BigInt((await call("GET", "/api/buyer/me", undefined, key)).json.balance);
    const diff = BigInt(r.json.billing.costShannons) - charged;
    return charged > 0n && diff >= 0n && diff <= 1n;
  }, "buyer charged for the bytes");
  const bad = await call("POST", "/api/localview/fetch", { url: "https://shop.acme.example/", country: "NG" }, "pb_test_wrong");
  assert.equal(bad.status, 401);
});

test("sharers are routed by the country their exit really is in, not the one they declare", async () => {
  // The agent declares NG but its address geolocates to IN.
  const { call, gw } = await setup({ geo: fakeGeo("IN"), fetcher: staticFetcher(PAGE()) });
  assert.equal(gw.tunnels.list()[0]!.country, "IN");
  assert.equal(gw.tunnels.list()[0]!.declaredCountry, "NG");
  assert.equal((await call("POST", "/api/localview/fetch", { url: "https://www.wikipedia.org/", country: "NG" })).status, 503);
  const r = await call("POST", "/api/localview/fetch", { url: "https://www.wikipedia.org/", country: "IN" });
  assert.equal(r.status, 200);
  assert.equal(r.json.exit.city, "Delhi");
  const net = await call("GET", "/api/network");
  assert.equal(net.json.sharers[0].country, "IN");
  assert.equal(net.json.hubWss, "/dns4/fiber.test/tcp/443/wss/p2p/QmHub");
});

/** A minimal browser sharer: speaks the tunnel protocol like the extension does. */
async function browserSharer(api: string, pubkey: string, token: string, page: Buffer) {
  const ws = new WebSocket(api.replace("http", "ws") + "/tunnel");
  const liquidity: string[] = [];
  const fetches: string[] = [];
  await new Promise<void>((r) => ws.once("open", () => r()));
  ws.send(encodeMessage({
    type: "hello", protocol: PROTOCOL_VERSION, agentVersion: "perbyte-extension/test", fiberPubkey: pubkey, country: "NG",
    settings: { dailyCapBytes: 0, allowedHours: [], timezone: "UTC", blockedCategories: [], maxStreams: 4 }, token,
    capabilities: ["fetch"], client: "browser",
    wallet: { lock: { code_hash: "0x9bd7e06f3ecf4be0f2fcd2188b23f1b9fcc88e5d4b65a8637b17723bbda3cce8", hash_type: "type", args: "0x" + "11".repeat(20) } },
  }));
  ws.on("message", (data, isBinary) => {
    if (isBinary) return;
    const p = parseGatewayMessage(data.toString());
    if (!p.ok) return;
    const m = p.value;
    if (m.type === "liquidity") liquidity.push(m.state);
    if (m.type === "fetch") {
      fetches.push(m.url);
      ws.send(encodeMessage({ type: "fetch_head", streamId: m.streamId, status: 200, finalUrl: m.url, contentType: "text/html", headers: {} }));
      ws.send(encodeData(m.streamId, page));
      ws.send(encodeMessage({ type: "close", streamId: m.streamId, reason: "fetched" }));
    }
  });
  return { ws, liquidity, fetches };
}

test("a browser sharer gets a sponsored deposit and a hub channel before any traffic, then serves fetch jobs", async () => {
  const hub = new FakeHub();
  hub.initFailures = 2; // the hub lists the peer before its Init message arrives
  const sponsor = { sent: [] as string[] };
  const { call, api, gw } = await setup({ hub, sponsor, agent: false, fetcher: undefined, env: { PERBYTE_CHANNEL_FUNDING_CKB: "300" } });
  const pubkey = "03" + crypto.randomBytes(32).toString("hex");
  const reg = await call("POST", "/api/sharers/register", { fiberPubkey: pubkey, country: "NG" });
  const b = await browserSharer(api, pubkey, reg.json.token, PAGE());
  cleanups.push(() => b.ws.close());
  await until(() => b.liquidity.includes("waiting_peer"), "told to connect to the hub");
  // Not routable yet: the gateway has no way to pay it.
  assert.equal((await call("GET", "/api/localview/countries")).json.countries.length, 0);
  assert.equal((await call("POST", "/api/localview/fetch", { url: "https://www.wikipedia.org/", country: "NG" })).status, 503);

  hub.peers.add(pubkey); // the extension's node dials the hub
  await until(() => b.liquidity.includes("ready"), "channel ready", 5_000);
  assert.deepEqual(b.liquidity.filter((s, i, a) => a.indexOf(s) === i), ["checking", "waiting_peer", "sponsoring", "opening", "ready"]);
  assert.deepEqual(sponsor.sent, [String(300n * 100_000_000n)], "one 300 CKB deposit (channel accept + rulebook cell)");
  assert.equal(hub.opened.length, 1);
  assert.equal(hub.openAttempts, 3, "opens refused before the peer's Init are retried");
  assert.equal(hub.opened[0]!.funding_amount, "0x" + (300n * 100_000_000n).toString(16));
  assert.equal(hub.opened[0]!.public, false);
  const session = gw.tunnels.list()[0]!;
  assert.equal(session.hopHints.length, 1, "payments carry a hop hint for the private channel");
  assert.equal(session.hopHints[0]!.pubkey, hub.pubkey);
  assert.equal(session.hopHints[0]!.channel_outpoint, "0x" + "cd".repeat(32) + "00000000", "outpoint in fnn's string form");
  assert.equal((gw.db.prepare("SELECT state FROM hub_channels WHERE pubkey = ?").get(pubkey) as { state: string }).state, "ready");

  const r = await call("POST", "/api/localview/fetch", { url: "https://www.wikipedia.org/", country: "NG" });
  assert.equal(r.status, 200, JSON.stringify(r.json));
  assert.equal(r.json.exit.client, "browser");
  assert.deepEqual(b.fetches, ["https://www.wikipedia.org/"]);

  // Reconnecting reuses the channel: no second deposit, no second open.
  b.ws.close();
  await until(() => gw.tunnels.list().length === 0, "session closed");
  const again = await browserSharer(api, pubkey, reg.json.token, PAGE());
  cleanups.push(() => again.ws.close());
  await until(() => again.liquidity.includes("ready"), "ready again");
  assert.equal(hub.opened.length, 1);
  assert.equal(sponsor.sent.length, 1);
});

test("a browser sharer that reconnects while its channel is opening still gets the channel", async () => {
  const hub = new FakeHub();
  hub.readyAfterMs = 600;
  const { call, api, gw } = await setup({ hub, sponsor: null, agent: false, fetcher: undefined });
  const pubkey = "03" + crypto.randomBytes(32).toString("hex");
  hub.peers.add(pubkey);
  const reg = await call("POST", "/api/sharers/register", { fiberPubkey: pubkey, country: "NG" });
  const b = await browserSharer(api, pubkey, reg.json.token, PAGE());
  await until(() => b.liquidity.includes("opening"), "opening");
  b.ws.close(); // the browser restarts mid-open
  await until(() => gw.tunnels.list().length === 0, "session closed");
  const again = await browserSharer(api, pubkey, reg.json.token, PAGE());
  cleanups.push(() => again.ws.close());
  await until(() => again.liquidity.includes("ready"), "the new session is told its channel is ready", 5_000);
  assert.equal(hub.opened.length, 1, "no second channel");
  assert.equal(gw.tunnels.list()[0]!.hopHints.length, 1);
});

test("a desktop agent never gets fetch jobs it did not announce, and browser sharers never get CONNECT tunnels", async () => {
  const { gw } = await setup({ fetcher: staticFetcher(PAGE()) });
  const s = gw.tunnels.list()[0]!;
  assert.deepEqual(s.info.capabilities, ["connect", "fetch"]);
  assert.equal(gw.tunnels.pick("market_research", "NG", "fetch"), s);
  assert.equal(gw.tunnels.pick("market_research", "NG", "connect"), s);
  s.info.capabilities = ["fetch"];
  assert.equal(gw.tunnels.pick("market_research", "NG", "connect"), null);
});

test("LocalView showcase saves complete sandbox fetches with preimages, serves previews after memory eviction, and keeps 3 per country", async () => {
  const { call, gw } = await setup({
    geo: fakeGeo("IN", "AS24560 Bharti Airtel Ltd."),
    fetcher: staticFetcher(PAGE()),
    env: { PERBYTE_SANDBOX_FETCHES_PER_DAY: "10" },
  });

  // Fetch 4 distinct sandbox URLs for IN: only the newest 3 should remain in the showcase.
  const urls = [
    "https://www.wikipedia.org/wiki/One",
    "https://www.wikipedia.org/wiki/Two",
    "https://www.wikipedia.org/wiki/Three",
    "https://www.wikipedia.org/wiki/Four",
  ];
  const ids: string[] = [];
  for (const url of urls) {
    const r = await call("POST", "/api/localview/fetch", { url, country: "IN" });
    assert.equal(r.status, 200, JSON.stringify(r.json));
    ids.push(r.json.id);
    await new Promise((res) => setTimeout(res, 15));
  }

  const recent = await call("GET", "/api/localview/recent");
  assert.equal(recent.status, 200);
  assert.equal(recent.json.fetches.length, 3, "only the 3 newest fetches per country are kept");
  assert.deepEqual(
    recent.json.fetches.map((f: { url: string }) => f.url),
    [urls[3], urls[2], urls[1]],
    "ordered newest first",
  );

  const latest = recent.json.fetches[0];
  assert.equal(latest.id, ids[3]);
  assert.equal(latest.country, "IN");
  assert.equal(latest.exit.network, "Bharti Airtel Ltd.");
  assert.equal("html" in latest, false, "recent API omits raw HTML");
  assert.ok(latest.preview?.path === `/api/localview/view/${ids[3]}`);
  assert.ok(latest.receipts.length >= 1, "at least one Fiber receipt stored");
  for (const rc of latest.receipts) {
    assert.ok(rc.preimage, "receipt carries a preimage");
    assert.equal(preimageMatches(rc.preimage, rc.paymentHash), true, "sha256(preimage) == paymentHash");
  }

  // Simulate restart / memory eviction: preview must still be served from SQLite with identical CSP.
  gw.localview.clearPreviews();
  const view = await fetch(`http://127.0.0.1:${gw.apiPort}${latest.preview.path}`);
  assert.equal(view.status, 200);
  assert.match(view.headers.get("content-security-policy") ?? "", /sandbox/);
  assert.match(view.headers.get("content-security-policy") ?? "", /default-src 'none'/);
  assert.equal(view.headers.get("x-frame-options"), "SAMEORIGIN");
  assert.equal(view.headers.get("referrer-policy"), "no-referrer");
  const html = await view.text();
  assert.match(html, /<base href="https:\/\/www\.wikipedia\.org\/wiki\/Four">/);
  const raw = await fetch(`http://127.0.0.1:${gw.apiPort}${latest.preview.rawPath}`);
  assert.equal(raw.status, 200);
  assert.match(raw.headers.get("content-type") ?? "", /text\/plain/);
});

test("LocalView showcase enforces privacy, ignores partial/failed fetches, and skips HTML over 1 MiB", async () => {
  // 1. Oversized (> 1 MiB) sandbox HTML: row saved with receipts, but html is left null.
  const oversized = PAGE("x".repeat(MIB + 4096));
  const { call, gw, fiber } = await setup({
    geo: fakeGeo("NG", "AS29465 MTN Nigeria"),
    fetcher: staticFetcher(oversized),
    env: { PERBYTE_SANDBOX_FETCHES_PER_DAY: "10" },
  });
  const bigRes = await call("POST", "/api/localview/fetch", { url: "https://www.netflix.com/", country: "NG" });
  assert.equal(bigRes.status, 200);
  const recentBig = await call("GET", "/api/localview/recent");
  assert.equal(recentBig.json.fetches.length, 1);
  assert.equal(recentBig.json.fetches[0].preview, null, "HTML over 1 MiB is not stored");
  gw.localview.clearPreviews();
  const expired = await fetch(`http://127.0.0.1:${gw.apiPort}/api/localview/view/${bigRes.json.id}`);
  assert.equal(expired.status, 404, "oversized page has no persisted preview");

  // 2. Buyer-key fetch to a non-sandbox host is never saved to the showcase.
  const signup = await call("POST", "/api/buyers", {
    company: "Private Co", website: "https://private.example", contactName: "Buyer", contactEmail: "b@private.example",
    country: "SG", category: "price_monitoring", useCase: "Checking private competitor catalog pricing.", patterns: ["secret.private.example"],
  });
  const key = (await call("POST", `/api/admin/buyers/${signup.json.id}/review`, { status: "approved" }, ADMIN)).json.apiKey as string;
  const topup = await call("POST", "/api/buyer/topups", { amount: String(100n * 100_000_000n) }, key);
  fiber.payExternal(topup.json.invoice);
  await until(async () => (await call("GET", "/api/buyer/me", undefined, key)).json.balance !== "0", "top-up credited");
  const buyerFetch = await call("POST", "/api/localview/fetch", { url: "https://secret.private.example/prices", country: "NG" }, key);
  assert.equal(buyerFetch.status, 200);
  const recentAfterBuyer = await call("GET", "/api/localview/recent");
  assert.equal(recentAfterBuyer.json.fetches.length, 1, "buyer fetch not added to showcase");
  assert.ok(!JSON.stringify(recentAfterBuyer.json).includes("secret.private.example"));

  // 3. Partial and failed fetches are never saved.
  const partialFetcher: Fetcher = async (url) => {
    async function* gen() {
      yield Buffer.from("<!doctype html><html><body>half");
      throw new Error("upstream reset");
    }
    return { status: 200, finalUrl: url, contentType: "text/html", headers: { "content-length": "50000" }, body: Readable.from(gen()) as unknown as IncomingMessage };
  };
  const failingFetcher: Fetcher = async () => { throw new Error("connection refused"); };

  const partialEnv = await setup({ geo: fakeGeo("DE", "AS3320 Telekom"), fetcher: partialFetcher });
  const pRes = await partialEnv.call("POST", "/api/localview/fetch", { url: "https://www.wikipedia.org/", country: "DE" });
  assert.equal(pRes.status, 200);
  assert.equal(pRes.json.complete, false);
  assert.equal((await partialEnv.call("GET", "/api/localview/recent")).json.fetches.length, 0, "partial fetch not saved");

  const failEnv = await setup({ geo: fakeGeo("DE", "AS3320 Telekom"), fetcher: failingFetcher });
  const fRes = await failEnv.call("POST", "/api/localview/fetch", { url: "https://www.wikipedia.org/", country: "DE" });
  assert.equal(fRes.status, 502);
  assert.equal((await failEnv.call("GET", "/api/localview/recent")).json.fetches.length, 0, "failed fetch not saved");
});

test("GET /api/network returns lastSeenAt (now while online, latest session ended_at once offline)", async () => {
  const empty = await setup({ agent: false });
  assert.equal((await empty.call("GET", "/api/network")).json.lastSeenAt, null, "null before any sharer has connected");

  const { call, gw, tunnel } = await setup({ fetcher: staticFetcher(PAGE()) });
  const beforeOnline = Date.now();
  const liveNet = await call("GET", "/api/network");
  assert.equal(liveNet.status, 200);
  assert.equal(liveNet.json.sharersOnline, 1);
  assert.ok(typeof liveNet.json.lastSeenAt === "number" && liveNet.json.lastSeenAt >= beforeOnline - 50, "lastSeenAt is now while online");

  tunnel!.stop();
  await until(() => gw.tunnels.list().length === 0, "sharer disconnected");
  const afterOffline = Date.now();
  const offlineNet = await call("GET", "/api/network");
  assert.equal(offlineNet.json.sharersOnline, 0);
  const row = gw.db.prepare("SELECT MAX(ended_at) AS t FROM sessions").get() as { t: number };
  assert.equal(offlineNet.json.lastSeenAt, row.t, "lastSeenAt equals latest sessions.ended_at when offline");
  assert.ok(offlineNet.json.lastSeenAt <= afterOffline);
});

test("LocalView showcase backfills late preimages, keeps 3 rows independently per country, and never stores buyer-key fetches even on sandbox hosts", async () => {
  const { call, gw, fiber } = await setup({
    geo: fakeGeo("IN", "AS24560 Bharti Airtel Ltd."),
    fetcher: staticFetcher(PAGE()),
    env: { PERBYTE_SANDBOX_FETCHES_PER_DAY: "20" },
  });

  // Fetch once in IN, then simulate a receipt whose preimage arrived after the fetch saved.
  const first = await call("POST", "/api/localview/fetch", { url: "https://www.wikipedia.org/wiki/Backfill", country: "IN" });
  assert.equal(first.status, 200);
  const stored = gw.repo.recentShowcase()[0]!;
  const parsed = JSON.parse(stored.receipts) as { paymentHash: string; preimage: string | null; amount: string; fee: string | null; latencyMs: number | null; settledAt: number | null }[];
  assert.ok(parsed.length >= 1);
  const originalPreimage = parsed[0]!.preimage!;
  assert.ok(originalPreimage);
  // Wipe preimage in showcase JSON only (payouts table still has it, like after ReceiptBook.backfill()).
  gw.repo.updateShowcaseReceipts(stored.id, JSON.stringify(parsed.map((r) => ({ ...r, preimage: null }))));
  const refilled = await call("GET", "/api/localview/recent");
  assert.equal(refilled.json.fetches[0].receipts[0].preimage, originalPreimage, "recent API backfills missing preimage from payouts");
  assert.equal(preimageMatches(refilled.json.fetches[0].receipts[0].preimage, parsed[0]!.paymentHash), true);
  // Persisted back into localview_showcase so subsequent reads don't miss it.
  const persisted = JSON.parse(gw.repo.recentShowcase()[0]!.receipts) as { preimage: string | null }[];
  assert.equal(persisted[0]!.preimage, originalPreimage);

  // Buyer-key fetch even to a sandbox-listed host (e.g. with private buyer path) must not be saved.
  const signup = await call("POST", "/api/buyers", {
    company: "Buyer Co", website: "https://buyer.example", contactName: "Buyer", contactEmail: "b@buyer.example",
    country: "SG", category: "market_research", useCase: "Researching public pages with an approved buyer key.", patterns: ["www.wikipedia.org"],
  });
  const key = (await call("POST", `/api/admin/buyers/${signup.json.id}/review`, { status: "approved" }, ADMIN)).json.apiKey as string;
  const topup = await call("POST", "/api/buyer/topups", { amount: String(100n * 100_000_000n) }, key);
  fiber.payExternal(topup.json.invoice);
  await until(async () => (await call("GET", "/api/buyer/me", undefined, key)).json.balance !== "0", "top-up credited");
  const bf = await call("POST", "/api/localview/fetch", { url: "https://www.wikipedia.org/wiki/BuyerSecretQuery", country: "IN" }, key);
  assert.equal(bf.status, 200);
  const afterBuyer = await call("GET", "/api/localview/recent");
  assert.equal(afterBuyer.json.fetches.length, 1);
  assert.ok(!JSON.stringify(afterBuyer.json).includes("BuyerSecretQuery"));

  // Multi-country retention: saving 4 rows for DE leaves IN's row intact and keeps 3 for DE.
  for (let i = 1; i <= 4; i++) {
    gw.repo.saveShowcase({
      id: `lv_de_${i}`, createdAt: Date.now() + i, country: "DE", url: `https://www.netflix.com/${i}`, finalUrl: `https://www.netflix.com/de/${i}`,
      exitCountry: "DE", exitNetwork: "Deutsche Telekom", exitCity: "Berlin", exitIp: "203.0.113.x", exitVerified: true,
      sharer: "02abcd…1234", client: "browser", status: 200, bytes: 1024, firstByteMs: 120, totalMs: 300,
      facts: JSON.stringify({ title: `DE ${i}`, lang: "de", prices: ["€4.99"], currency: "EUR" }),
      legs: "[]", receipts: "[]", contentType: "text/html", html: "<html><body>DE</body></html>",
    });
  }
  const multi = await call("GET", "/api/localview/recent");
  const byCountry = new Map<string, number>();
  for (const f of multi.json.fetches as { country: string }[]) byCountry.set(f.country, (byCountry.get(f.country) ?? 0) + 1);
  assert.equal(byCountry.get("IN"), 1, "IN showcase row preserved");
  assert.equal(byCountry.get("DE"), 3, "DE trimmed to newest 3 rows");
});
