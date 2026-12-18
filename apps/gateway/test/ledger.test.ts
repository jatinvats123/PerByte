// F3: sharers' rulebook cells, public receipts with preimages, receipt roots anchored "on chain",
// and the independent verifier, end to end in one process (CKB and Fiber faked).
import { test, after } from "node:test";
import assert from "node:assert/strict";
import crypto from "node:crypto";
import { Readable } from "node:stream";
import type { IncomingMessage } from "node:http";
import pino from "pino";
import type { FiberClient } from "@perbyte/fiber";
import {
  Category, MIB, RULEBOOK_CATEGORIES, RULEBOOK_CELL_CKB, bytesToHex, decodeAnchor, decodeRulebook, encodeAnchor, encodeRulebook, localDayStart,
  merkleProof, merkleRoot, nodeIdOf, preimageMatches, receiptLeaf, rulebookFor, rulebookRefusal, summarize, utcOffsetMinutes, verifyProof,
  type LockScript, type Receipt, type Rulebook,
} from "@perbyte/protocol";
import { loadConfig } from "../src/config.ts";
import { startGateway, type Gateway } from "../src/gateway.ts";
import type { AnchorWriter, RulebookFinder } from "../src/chain.ts";
import { loadConfig as loadAgentConfig } from "../../sharer-agent/src/config.ts";
import { AgentStore } from "../../sharer-agent/src/store.ts";
import { TunnelClient } from "../../sharer-agent/src/tunnel/client.ts";
import type { Fetcher } from "../../sharer-agent/src/relay.ts";
import { runVerify } from "../../../scripts/verify.ts";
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

// ── Formats ──────────────────────────────────────────────────────────────────

test("rulebook cell: 36 bytes, round-trips, matches the protocol's categories", () => {
  assert.deepEqual([...RULEBOOK_CATEGORIES], Category.options, "bit order is the Category enum order");
  const pubkey = "02" + "11".repeat(32);
  const r: Rulebook = { nodeId: nodeIdOf(pubkey), dailyCapMiB: 2048, allowedHours: [0, 8, 9, 23], utcOffsetMin: 330, blockedCategories: ["ad_verification", "seo_monitoring"] };
  const data = encodeRulebook(r);
  assert.equal(data.length, 36);
  assert.equal(RULEBOOK_CELL_CKB, 97);
  assert.deepEqual(decodeRulebook(data), r);
  assert.deepEqual(decodeRulebook(bytesToHex(data)), r);
  assert.equal(decodeRulebook(data.subarray(0, 35)), null);
  assert.deepEqual(decodeRulebook(encodeRulebook({ ...r, utcOffsetMin: -300 }))!.utcOffsetMin, -300, "negative offsets survive");

  assert.equal(utcOffsetMinutes("Asia/Kolkata"), 330);
  assert.equal(utcOffsetMinutes("UTC"), 0);
  assert.equal(utcOffsetMinutes("Not/AZone"), 0);
  const fromSettings = rulebookFor(pubkey, { dailyCapMiB: 500, allowedHours: [9, 9, 10], timezone: "Asia/Kolkata", blockedCategories: ["app_qa"] });
  assert.deepEqual(fromSettings.allowedHours, [9, 10]);
  assert.equal(fromSettings.utcOffsetMin, 330);

  // 2026-12-18 20:00 UTC is 01:30 on the 19th in India: the local day starts 18:30 UTC.
  const at = Date.UTC(2026, 11, 18, 20, 0);
  assert.equal(localDayStart(at, 330), Date.UTC(2026, 11, 18, 18, 30));
  const rules: Rulebook = { ...r, allowedHours: [1], dailyCapMiB: 1 };
  assert.equal(rulebookRefusal(rules, { category: "price_monitoring", at, usedTodayBytes: 0 }), null);
  assert.match(rulebookRefusal(rules, { category: "ad_verification", at, usedTodayBytes: 0 })!, /refuses/);
  assert.match(rulebookRefusal(rules, { category: "price_monitoring", at: at + 3_600_000, usedTodayBytes: 0 })!, /hours/);
  assert.match(rulebookRefusal(rules, { category: "price_monitoring", at, usedTodayBytes: MIB })!, /cap/);
});

test("receipts: preimages, Merkle roots and proofs, anchor cell", () => {
  const mk = (i: number): Receipt => {
    const pre = crypto.randomBytes(32);
    return { paymentHash: "0x" + crypto.createHash("sha256").update(pre).digest("hex"), preimage: "0x" + pre.toString("hex"), amount: String(1_000_000 + i), sharer: "03" + "22".repeat(32), settledAt: 1_700_000_000_000 + i };
  };
  const rs = Array.from({ length: 7 }, (_, i) => mk(i));
  assert.ok(rs.every((r) => preimageMatches(r.preimage, r.paymentHash)));
  assert.equal(preimageMatches(rs[0]!.preimage, rs[1]!.paymentHash), false);
  assert.equal(preimageMatches("0xzz", rs[0]!.paymentHash), false);
  for (let n = 1; n <= 7; n++) {
    const leaves = rs.slice(0, n).map(receiptLeaf);
    const root = merkleRoot(leaves);
    for (let i = 0; i < n; i++) assert.ok(verifyProof(leaves[i]!, merkleProof(leaves, i), root), `proof ${i} of ${n}`);
    assert.equal(verifyProof(receiptLeaf({ ...rs[0]!, amount: "1" }), merkleProof(leaves, 0), root), false, "a changed receipt fails");
  }
  const s = summarize(20261218, 1_800_000_000_000, [...rs].reverse());
  assert.equal(s.root, summarize(20261218, 1_800_000_000_000, rs).root, "order-independent input, canonical order");
  assert.equal(s.count, 7);
  const data = encodeAnchor(s);
  assert.equal(data.length, 60);
  assert.deepEqual(decodeAnchor(data), s);
});

// ── Gateway end to end ───────────────────────────────────────────────────────

/** A CKB stand-in: transactions by hash, a rulebook finder over them and an anchor writer. */
class FakeChain {
  readonly txs = new Map<string, { lockArgs: string; data: string }[]>();
  readonly live = new Map<string, string>(); // lock args -> rulebook outPoint
  readonly operator = "0x" + "0e".repeat(20);
  anchorsWritten = 0;
  put(outputs: { lockArgs: string; data: string }[]) {
    const hash = "0x" + crypto.randomBytes(32).toString("hex");
    this.txs.set(hash, outputs);
    return hash;
  }
  publishRulebook(lock: LockScript, r: Rulebook) {
    const hash = this.put([{ lockArgs: lock.args, data: bytesToHex(encodeRulebook(r)) }]);
    this.live.set(lock.args, `${hash}:0`);
    return `${hash}:0`;
  }
  finder(): RulebookFinder {
    return {
      find: async (lock) => {
        const op = this.live.get(lock.args);
        if (!op) return null;
        const [hash, i] = op.split(":");
        return { outPoint: op, data: this.txs.get(hash!)![Number(i)]!.data };
      },
    };
  }
  writer(): AnchorWriter {
    return {
      writeAnchor: async (data) => { this.anchorsWritten++; return this.put([{ lockArgs: this.operator, data: bytesToHex(data) }]); },
      waitCommitted: async () => {},
    };
  }
  outputs = async (hash: string) => this.txs.get(hash) ?? null;
}

const staticFetcher = (bytes: number): Fetcher => async (url) => ({
  status: 200, finalUrl: url, contentType: "text/html", headers: {},
  body: Readable.from([Buffer.concat([Buffer.from("<!doctype html><title>t</title>"), Buffer.alloc(bytes, 0x61)])]) as unknown as IncomingMessage,
});

async function setup(chain: FakeChain, pageBytes: number) {
  const fiber = new FakeFiberNetwork();
  const gatewayNode = fiber.node("gateway");
  const sharerNode = fiber.node("sharer");
  const config = loadConfig({
    PERBYTE_ENV: "test", PERBYTE_API_PORT: "0", PERBYTE_PROXY_PORT: "0", PERBYTE_DB: ":memory:", PERBYTE_CUTOFF_MS: "800",
    PERBYTE_PREPAY_TICKS: "2", PERBYTE_ADMIN_TOKEN: ADMIN, PERBYTE_GEOIP_URL: "", PERBYTE_SANDBOX_BYTES_PER_DAY: String(200 * MIB),
  });
  const gw: Gateway = await startGateway(config, gatewayNode as unknown as FiberClient, log, {
    paymaster: { paymentTimeoutMs: 2_000 },
    rulebookFinder: chain.finder(),
    rulebookRefreshMs: 60_000,
    anchorWriter: chain.writer(),
    localviewSettleMs: 1_500,
  });
  cleanups.push(() => gw.close());
  const api = `http://127.0.0.1:${gw.apiPort}`;
  const call = async (method: string, path: string, body?: unknown, auth?: string) => {
    const res = await fetch(api + path, { method, headers: { "Content-Type": "application/json", ...(auth ? { Authorization: `Bearer ${auth}` } : {}) }, body: body === undefined ? undefined : JSON.stringify(body) });
    const text = await res.text();
    let json: any = null;
    try { json = JSON.parse(text); } catch { json = text; }
    return { status: res.status, json };
  };
  const lock: LockScript = { code_hash: "0x9bd7e06f3ecf4be0f2fcd2188b23f1b9fcc88e5d4b65a8637b17723bbda3cce8", hash_type: "type", args: "0x" + "5a".repeat(20) };
  const reg = await call("POST", "/api/sharers/register", { fiberPubkey: sharerNode.pubkey, country: "in" });
  const agentConfig = loadAgentConfig({ PERBYTE_GATEWAY_URL: api, PERBYTE_AGENT_DB: ":memory:", PERBYTE_COUNTRY: "IN", PERBYTE_TIMEZONE: "UTC" });
  const store = new AgentStore(":memory:");
  const tunnel = new TunnelClient(agentConfig, { fiberPubkey: sharerNode.pubkey, token: reg.json.token, lock }, sharerNode as unknown as FiberClient, store,
    () => store.settings("UTC"), log, undefined, staticFetcher(pageBytes));
  tunnel.start();
  cleanups.push(() => tunnel.stop());
  await until(() => tunnel.state === "connected" && gw.tunnels.list().length === 1, "agent connected");
  const session = gw.tunnels.list()[0]!;
  assert.deepEqual(session.info.wallet?.lock, lock, "agent declares its node's funding lock");
  return { gw, call, lock, session, sharer: sharerNode.pubkey, fetchPage: () => call("POST", "/api/localview/fetch", { url: "https://www.wikipedia.org/", country: "IN" }) };
}

test("gateway obeys the sharer's on-chain rulebook, publishes receipts, anchors roots; verify checks it all", async () => {
  const chain = new FakeChain();
  const { gw, call, lock, session, sharer, fetchPage } = await setup(chain, Math.round(1.5 * MIB));
  const rules = (patch: Partial<Rulebook>): Rulebook => ({ nodeId: nodeIdOf(sharer), dailyCapMiB: 0, allowedHours: [], utcOffsetMin: 0, blockedCategories: [], ...patch });

  // No rulebook cell: routed as before, nothing recorded.
  let r = await fetchPage();
  assert.equal(r.status, 200, JSON.stringify(r.json));
  assert.equal(gw.repo.streamTotals().underRulebook, 0);

  // The sharer refuses market research (the sandbox's use): the gateway must not route it.
  const refusing = chain.publishRulebook(lock, rules({ blockedCategories: ["market_research"] }));
  await gw.rulebooks!.refresh(session);
  assert.equal(session.rulebook?.outPoint, refusing);
  r = await fetchPage();
  assert.equal(r.status, 503, "refused by the on-chain rulebook");

  // A rulebook naming another node is ignored (no one can impose rules on someone else's node).
  chain.publishRulebook(lock, { ...rules({ blockedCategories: [] }), nodeId: nodeIdOf("03" + "99".repeat(32)) });
  await gw.rulebooks!.refresh(session);
  assert.equal(session.rulebook?.outPoint, refusing, "kept the sharer's own rulebook");

  // Outside the sharer's hours: refused.
  const hour = new Date().getUTCHours();
  chain.publishRulebook(lock, rules({ allowedHours: [(hour + 12) % 24] }));
  await gw.rulebooks!.refresh(session);
  assert.equal((await fetchPage()).status, 503, "outside sharing hours");

  // Daily cap of 3 MiB: 1.5 MiB served earlier today, so one more page goes (3 MiB used), the next is refused.
  const capped = chain.publishRulebook(lock, rules({ dailyCapMiB: 3, allowedHours: [hour] }));
  await gw.rulebooks!.refresh(session);
  r = await fetchPage();
  assert.equal(r.status, 200, JSON.stringify(r.json));
  assert.equal((await fetchPage()).status, 503, "daily cap reached");
  const capRow = gw.repo.publicStreams(0, 100).find((s) => s.rulebook === capped);
  assert.ok(capRow, "the stream records the rulebook cell it ran under");
  assert.equal(capRow.sharer_pubkey, sharer);

  // Lift the cap again and let a few more MiB through.
  chain.publishRulebook(lock, rules({ dailyCapMiB: 100 }));
  await gw.rulebooks!.refresh(session);
  for (let i = 0; i < 2; i++) assert.equal((await fetchPage()).status, 200);
  await until(() => gw.paymaster.stats.paid >= 5, "ticks paid");

  // Receipts: every settled payout, with a preimage that hashes to its payment hash.
  const live = await call("GET", "/api/live");
  assert.equal(live.status, 200);
  assert.ok(live.json.totals.receipts >= 5);
  assert.ok(live.json.receipts.every((x: any) => preimageMatches(x.preimage, x.paymentHash)));
  assert.equal(live.json.sharers[0].rulebook.rules.dailyCapMiB, 100);
  assert.equal((await call("GET", "/api/live/rulebooks")).json.rulebooks.length, 4, "every cell the gateway enforced is recorded");
  const streams = (await call("GET", "/api/live/streams")).json.streams;
  assert.ok(streams.every((s: any) => /^[0-9a-f]{24}$/.test(s.host)), "hosts only as keyed hashes");
  assert.ok(!JSON.stringify(streams).includes("wikipedia"));

  // Preimage backfill: a payout that settled without one gets it from get_payment.
  const some = live.json.receipts[0].paymentHash;
  gw.db.prepare("UPDATE payouts SET preimage = NULL WHERE payment_hash = ?").run(some);
  assert.equal((await call("GET", "/api/live")).json.totals.awaitingPreimage, 1);
  assert.equal(await gw.receipts.backfill(), 1);
  assert.equal(gw.repo.receipt(some)?.preimage, live.json.receipts[0].preimage);

  // Anchor today's root; a second anchor with nothing new is skipped.
  assert.equal((await call("POST", "/api/admin/anchor")).status, 401, "admin only");
  const a1 = await call("POST", "/api/admin/anchor", undefined, ADMIN);
  assert.equal(a1.json.skipped, false, JSON.stringify(a1.json));
  assert.equal((await call("POST", "/api/admin/anchor", undefined, ADMIN)).json.reason, "unchanged since last anchor");
  await until(() => gw.repo.anchors()[0]?.status === "committed", "anchor committed");

  // A Merkle proof for one receipt checks out against the anchored root.
  const proof = (await call("GET", `/api/live/proof/${some}`)).json;
  assert.equal(proof.root, a1.json.root);
  assert.ok(verifyProof(receiptLeaf(proof.receipt), proof.proof, proof.anchor.root));

  // The independent verifier: everything checks out.
  const verify = () => runVerify({ getJson: async (p) => (await call("GET", p)).json, txOutputs: chain.outputs });
  let report = await verify();
  assert.equal(report.ok, true, JSON.stringify(report, (_k, v) => (typeof v === "bigint" ? v.toString() : v)));
  assert.equal(report.receipts.ok, report.receipts.total);
  assert.equal(report.anchors.ok, 1);
  assert.deepEqual(report.anchors.operators, [chain.operator]);
  assert.equal(report.streams.underRulebook, 3, "one page under the 3 MiB cap, two after it was lifted");
  assert.deepEqual(report.streams.bad, []);

  // Tampering is caught: an edited receipt no longer matches the root on chain...
  const row = gw.repo.receipt(some)!;
  gw.db.prepare("UPDATE payouts SET amount = '1' WHERE payment_hash = ?").run(some);
  report = await verify();
  assert.equal(report.ok, false);
  assert.equal(report.anchors.ok, 0, "anchored root no longer matches");
  gw.db.prepare("UPDATE payouts SET amount = ? WHERE payment_hash = ?").run(row.amount, some);
  // ...a forged preimage fails its hash...
  gw.db.prepare("UPDATE payouts SET preimage = ? WHERE payment_hash = ?").run("0x" + "00".repeat(32), some);
  report = await verify();
  assert.deepEqual(report.receipts.bad, [some]);
  gw.db.prepare("UPDATE payouts SET preimage = ? WHERE payment_hash = ?").run(row.preimage, some);
  // ...and a stream recorded under a rulebook that refused it is flagged.
  gw.db.prepare("UPDATE streams SET rulebook = ? WHERE id = ?").run(refusing, capRow.id);
  report = await verify();
  assert.equal(report.streams.bad.length, 1);
  assert.match(report.streams.bad[0]!, /refuses market_research/);
});
