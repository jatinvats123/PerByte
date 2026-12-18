// F4: reliability-ranked routing, mid-download failover between two home sharers, the pilot
// hypotheses, feedback and raw data export. One process: real API and tunnel, Fiber faked.
import { test, after } from "node:test";
import assert from "node:assert/strict";
import crypto from "node:crypto";
import { Readable } from "node:stream";
import type { IncomingMessage } from "node:http";
import pino from "pino";
import type { FiberClient } from "@perbyte/fiber";
import { MIB } from "@perbyte/protocol";
import { loadConfig } from "../src/config.ts";
import { startGateway } from "../src/gateway.ts";
import { NEW_SHARER_SCORE, scoreRow } from "../src/reliability.ts";
import { loadConfig as loadAgentConfig } from "../../sharer-agent/src/config.ts";
import { AgentStore } from "../../sharer-agent/src/store.ts";
import { TunnelClient } from "../../sharer-agent/src/tunnel/client.ts";
import type { FetchResult, Fetcher } from "../../sharer-agent/src/relay.ts";
import { FakeFiberNetwork } from "./fake-fiber.ts";

const log = pino({ level: process.env.TEST_LOG ?? "silent" });
const ADMIN = "test-admin-token-0123456789";
const cleanups: (() => unknown)[] = [];
after(async () => { for (const c of cleanups.reverse()) await c(); });
const sleep = (ms: number) => new Promise((r) => setTimeout(r, ms));

async function until<T>(fn: () => T | Promise<T>, label: string, timeoutMs = 10_000): Promise<NonNullable<T>> {
  const end = Date.now() + timeoutMs;
  for (;;) {
    const v = await fn();
    if (v) return v as NonNullable<T>;
    if (Date.now() > end) throw new Error(`timed out waiting for ${label}`);
    await sleep(20);
  }
}

const geo = (async () => new Response(JSON.stringify({ country: "NG", org: "AS29465 MTN Nigeria", city: "Lagos" }), { headers: { "Content-Type": "application/json" } })) as unknown as typeof fetch;

/** A gateway with one sharer agent per fetcher, all in Nigeria, connected in order. */
async function setup(fetchers: Fetcher[]) {
  const fiber = new FakeFiberNetwork();
  const config = loadConfig({
    PERBYTE_ENV: "test", PERBYTE_API_PORT: "0", PERBYTE_PROXY_PORT: "0", PERBYTE_DB: ":memory:", PERBYTE_CUTOFF_MS: "800",
    PERBYTE_PREPAY_TICKS: "2", PERBYTE_ADMIN_TOKEN: ADMIN, PERBYTE_GEOIP_URL: "http://geo.test/{ip}", PERBYTE_SANDBOX_FETCHES_PER_DAY: "20",
  });
  const gw = await startGateway(config, fiber.node("gateway") as unknown as FiberClient, log, {
    paymaster: { paymentTimeoutMs: 2_000 }, exitLookup: geo, localviewSettleMs: 1_500,
  });
  cleanups.push(() => gw.close());
  const api = `http://127.0.0.1:${gw.apiPort}`;
  const call = async (method: string, path: string, body?: unknown, auth?: string) => {
    const res = await fetch(api + path, {
      method, headers: { "Content-Type": "application/json", ...(auth ? { Authorization: `Bearer ${auth}` } : {}) },
      body: body === undefined ? undefined : JSON.stringify(body),
    });
    const text = await res.text();
    let json: any = null;
    try { json = JSON.parse(text); } catch { json = text; }
    return { status: res.status, json, text, headers: res.headers };
  };
  const sharers: { pubkey: string; tunnel: TunnelClient }[] = [];
  for (const [i, fetcher] of fetchers.entries()) {
    const node = fiber.node(`sharer${i}`);
    const reg = await call("POST", "/api/sharers/register", { fiberPubkey: node.pubkey, country: "ng" });
    const store = new AgentStore(":memory:");
    const tunnel = new TunnelClient(loadAgentConfig({ PERBYTE_GATEWAY_URL: api, PERBYTE_AGENT_DB: ":memory:", PERBYTE_COUNTRY: "NG", PERBYTE_TIMEZONE: "UTC" }),
      { fiberPubkey: node.pubkey, token: reg.json.token }, node as unknown as FiberClient, store, () => store.settings("UTC"), log, undefined, fetcher);
    tunnel.start();
    cleanups.push(() => tunnel.stop());
    await until(() => gw.tunnels.list().length === i + 1, `sharer ${i} connected`);
    sharers.push({ pubkey: node.pubkey.replace(/^0x/, ""), tunnel });
  }
  return { gw, call, sharers };
}

const BODY = Buffer.concat([Buffer.from("<!doctype html><html><head><title>Failover</title></head><body>"), crypto.randomBytes(Math.floor(2.5 * MIB)), Buffer.from("</body></html>")]);
const ETAG = '"v1"';

/** Serves BODY slowly; once `dropAfter` bytes are out it calls `drop()` (the sharer goes offline). */
function droppingFetcher(dropAfter: number, drop: () => void, extra: Record<string, string> = {}): Fetcher {
  return async (url) => {
    async function* gen() {
      for (let sent = 0; sent < BODY.length; sent += 128 * 1024) {
        yield BODY.subarray(sent, sent + 128 * 1024);
        await sleep(5);
        if (sent + 128 * 1024 >= dropAfter) { drop(); await sleep(300); return; }
      }
    }
    return { status: 200, finalUrl: url, contentType: "text/html", headers: { etag: ETAG, "content-length": String(BODY.length), "accept-ranges": "bytes", ...extra }, body: Readable.from(gen()) as unknown as IncomingMessage };
  };
}

/** A healthy sharer; honours Range + If-Range like a real server when `ranges` is true. */
function steadyFetcher(seen: { range?: { from: number; ifRange: string } }[], ranges = true): Fetcher {
  return async (url, opts): Promise<FetchResult> => {
    seen.push({ range: opts?.range });
    const r = opts?.range;
    if (ranges && r && r.ifRange === ETAG) {
      return { status: 206, finalUrl: url, contentType: "text/html", headers: { etag: ETAG, "content-range": `bytes ${r.from}-${BODY.length - 1}/${BODY.length}` }, body: Readable.from([BODY.subarray(r.from)]) as unknown as IncomingMessage };
    }
    return { status: 200, finalUrl: url, contentType: "text/html", headers: { etag: ETAG, "content-length": String(BODY.length) }, body: Readable.from([BODY]) as unknown as IncomingMessage };
  };
}

const sha = (b: Buffer | string) => crypto.createHash("sha256").update(b).digest("hex");

test("reliability score: new sharers start near the prior, drops and failures pull it down", () => {
  const base = { pubkey: "02aa", country: "NG", cohort: "pilot", client: "agent", sessions: 1, online_ms: 10 * 3_600_000, drops: 0, streams: 0, streams_failed: 0, paid: 0, pay_failed: 0 };
  assert.equal(scoreRow(base).score, NEW_SHARER_SCORE);
  const good = scoreRow({ ...base, streams: 400, paid: 300 }).score;
  const flaky = scoreRow({ ...base, streams: 400, streams_failed: 80, drops: 10, paid: 280, pay_failed: 20 }).score;
  assert.ok(good > NEW_SHARER_SCORE && flaky < NEW_SHARER_SCORE, `good ${good}, flaky ${flaky}`);
});

test("a sharer drops mid-download: the next one resumes with a Range request, both are paid, the pilot API counts it", async () => {
  const seen: { range?: { from: number; ifRange: string } }[] = [];
  let dropFirst = () => {};
  const { gw, call, sharers } = await setup([droppingFetcher(MIB, () => dropFirst()), steadyFetcher(seen)]);
  const [a, b] = sharers as [typeof sharers[0], typeof sharers[0]];
  dropFirst = () => a.tunnel.stop();

  const r = await call("POST", "/api/localview/fetch", { url: "https://www.wikipedia.org/", country: "NG" });
  assert.equal(r.status, 200, r.text);
  assert.equal(r.json.complete, true);
  assert.equal(r.json.legs.length, 2, JSON.stringify(r.json.legs));
  const [legA, legB] = r.json.legs;
  assert.ok(legA.bytes >= MIB / 2, `first sharer relayed ${legA.bytes}`);
  assert.equal(legB.resumedFrom, legA.bytes, "second sharer resumed exactly where the first stopped");
  assert.deepEqual(seen.map((s) => s.range), [{ from: legA.bytes, ifRange: ETAG }]);
  assert.equal(r.json.bytes, BODY.length);
  const raw = await fetch(`http://127.0.0.1:${gw.apiPort}${r.json.preview.rawPath}`);
  assert.equal(sha(Buffer.from(await raw.arrayBuffer())), sha(BODY.toString("utf8")), "the two halves make the original page");

  // Both sharers were paid over Fiber for what each relayed.
  await until(() => gw.repo.exportRows("payouts", 0).filter((p) => p.sharer_pubkey === b.pubkey && p.status === "success").length > 0, "second sharer paid");
  const paidA = gw.repo.exportRows("payouts", 0).filter((p) => p.sharer_pubkey === a.pubkey && p.status === "success").length;
  assert.ok(paidA >= 1, "first sharer paid for its part");

  // The pilot view.
  await until(() => gw.tunnels.list().length === 1, "first sharer gone");
  const p = await call("GET", "/api/network/pilot");
  assert.equal(p.status, 200);
  assert.deepEqual(p.json.hypotheses.map((h: { id: string }) => h.id), ["H1", "H2", "H3", "H4"]);
  const h = Object.fromEntries(p.json.hypotheses.map((x: { id: string }) => [x.id, x]));
  assert.equal(h.H1.status, "pending", "under 50 payouts: not enough to judge");
  assert.ok(h.H1.sample >= 2);
  assert.equal(h.H2.status, "pass", h.H2.detail);
  assert.equal(h.H3.status, "pending");
  assert.equal(h.H4.status, "pending");
  assert.match(h.H4.detail, /reach day 7 on \d{4}-\d{2}-\d{2}/);
  assert.equal(p.json.network.online, 1);
  assert.equal(p.json.network.sharersEver, 2);
  assert.deepEqual(p.json.network.failover, { fetches: 1, failovers: 1, recovered: 1 });
  assert.equal(p.json.network.manualChannelActions, 0);
  assert.equal(p.json.hourly.length, 48);
  assert.ok(p.json.hourly.at(-1).paid >= 2);
  assert.equal(p.json.leaderboard.length, 2);

  // Raw data: CSV, no buyer ids or URLs.
  const csv = await call("GET", "/api/network/export/localview.csv");
  assert.equal(csv.status, 200);
  assert.match(csv.headers.get("content-type") ?? "", /text\/csv/);
  assert.match(csv.text.split("\n")[0]!, /^id,country,exit_country,status,bytes,ms,legs,outcome,sandbox,created_at$/);
  assert.ok(!csv.text.includes("wikipedia"));
  assert.match((await call("GET", "/api/network/export/payouts.csv")).text, /^payment_hash,sharer_pubkey,/);
  assert.equal((await call("GET", "/api/network/export/buyers.csv")).status, 404);

  // Test-cohort sharers drop out of the pilot numbers.
  assert.equal((await call("POST", `/api/admin/sharers/${a.pubkey}/cohort`, { cohort: "test" })).status, 401);
  assert.equal((await call("POST", `/api/admin/sharers/${a.pubkey}/cohort`, { cohort: "test" }, ADMIN)).status, 200);
  const p2 = await call("GET", "/api/network/pilot");
  assert.equal(p2.json.network.sharersEver, 1);
  assert.equal(p2.json.leaderboard.length, 1);
});

test("a sharer that ignores the range starts the page over; nothing is spliced", async () => {
  const seen: { range?: { from: number; ifRange: string } }[] = [];
  let dropFirst = () => {};
  const { call, sharers } = await setup([droppingFetcher(MIB, () => dropFirst()), steadyFetcher(seen, false)]);
  dropFirst = () => sharers[0]!.tunnel.stop();
  const r = await call("POST", "/api/localview/fetch", { url: "https://www.wikipedia.org/", country: "NG" });
  assert.equal(r.status, 200, r.text);
  assert.equal(r.json.legs.length, 2);
  assert.equal(r.json.legs[1].resumedFrom, null, "fell back to the whole body");
  assert.equal(r.json.bytes, BODY.length);
  assert.equal(r.json.legs[1].bytes, BODY.length);
});

test("a compressed first response is never resumed by byte offset (browsers hand over decoded bytes)", async () => {
  const seen: { range?: { from: number; ifRange: string } }[] = [];
  let dropFirst = () => {};
  const { call, sharers } = await setup([droppingFetcher(MIB, () => dropFirst(), { "content-encoding": "gzip" }), steadyFetcher(seen)]);
  dropFirst = () => sharers[0]!.tunnel.stop();
  const r = await call("POST", "/api/localview/fetch", { url: "https://www.wikipedia.org/", country: "NG" });
  assert.equal(r.status, 200, r.text);
  assert.deepEqual(seen.map((s) => s.range), [undefined], "no Range asked of the second sharer");
  assert.equal(r.json.legs[1].resumedFrom, null);
  assert.equal(r.json.bytes, BODY.length);
});

test("a sharer that cuts the stream for non-payment leaves the page unfinished: the next sharer takes over", async () => {
  const seen: { range?: { from: number; ifRange: string } }[] = [];
  const cutting: Fetcher = async (url) => {
    async function* gen() { yield BODY.subarray(0, 300 * 1024); throw new Error("cut: unpaid"); }
    return { status: 200, finalUrl: url, contentType: "text/html", headers: { etag: ETAG, "content-length": String(BODY.length) }, body: Readable.from(gen()) as unknown as IncomingMessage };
  };
  const { call } = await setup([cutting, steadyFetcher(seen)]);
  const r = await call("POST", "/api/localview/fetch", { url: "https://www.wikipedia.org/", country: "NG" });
  assert.equal(r.status, 200, r.text);
  assert.equal(r.json.complete, true);
  assert.equal(r.json.legs.length, 2, JSON.stringify(r.json.legs));
  assert.notEqual(r.json.legs[0].outcome, "fetched");
  assert.equal(r.json.bytes, BODY.length);
});

test("feedback: validated, rate limited, published only when the author allows it and an admin approves", async () => {
  const { call } = await setup([steadyFetcher([])]);
  assert.equal((await call("POST", "/api/feedback", { role: "sharer", rating: 9, text: "x" })).status, 400);
  const ok = await call("POST", "/api/feedback", { role: "sharer", rating: 5, text: "Paid within a second, every MiB.", country: "ng", quoteOk: true });
  assert.equal(ok.status, 200);
  await call("POST", "/api/feedback", { role: "buyer", rating: 3, text: "Private note, do not publish." });
  let p = await call("GET", "/api/network/pilot");
  assert.equal(p.json.feedback.count, 2);
  assert.equal(p.json.feedback.avgRating, 4);
  assert.equal(p.json.feedback.quotes.length, 0, "nothing public before approval");
  const list = await call("GET", "/api/admin/feedback", undefined, ADMIN);
  for (const f of list.json) assert.equal((await call("POST", `/api/admin/feedback/${f.id}`, { approved: true }, ADMIN)).status, 200);
  p = await call("GET", "/api/network/pilot");
  assert.deepEqual(p.json.feedback.quotes.map((q: { text: string; country: string }) => [q.text, q.country]), [["Paid within a second, every MiB.", "NG"]]);
  for (let i = 0; i < 3; i++) assert.equal((await call("POST", "/api/feedback", { role: "visitor", rating: 4, text: `note ${i}` })).status, 200);
  assert.equal((await call("POST", "/api/feedback", { role: "visitor", rating: 4, text: "one too many" })).status, 429);
});
