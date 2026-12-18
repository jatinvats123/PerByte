// Typed data access for the gateway database. All SQL lives here.
import crypto from "node:crypto";
import { transaction, type Db } from "./db/index.ts";

export const sha256 = (s: string) => crypto.createHash("sha256").update(s).digest("hex");
export const newId = (prefix: string, bytes = 9) => `${prefix}_${crypto.randomBytes(bytes).toString("base64url")}`;
export const newSecret = (bytes = 32) => crypto.randomBytes(bytes).toString("base64url");

/** Constant-time comparison of two hex digests. */
function safeEqualHex(a: string, b: string): boolean {
  const ab = Buffer.from(a, "hex");
  const bb = Buffer.from(b, "hex");
  return ab.length === bb.length && crypto.timingSafeEqual(ab, bb);
}

export interface SharerRow {
  pubkey: string;
  country: string;
  status: "active" | "suspended";
  created_at: number;
  last_seen_at: number | null;
}

export type BuyerStatus = "pending" | "approved" | "rejected" | "suspended";

export interface BuyerRow {
  id: string;
  company: string;
  website: string;
  contact_name: string;
  contact_email: string;
  country: string;
  category: string;
  use_case: string;
  status: BuyerStatus;
  review_note: string | null;
  created_at: number;
  reviewed_at: number | null;
}

export interface NewBuyer {
  company: string;
  website: string;
  contactName: string;
  contactEmail: string;
  country: string;
  category: string;
  useCase: string;
  patterns: string[];
}

export const API_KEY_PREFIX = "pb_test_";

export interface ReceiptRow {
  payment_hash: string; preimage: string; amount: string; fee: string | null; sharer_pubkey: string;
  country: string | null; seq: number; latency_ms: number | null; settled_at: number;
}
export interface AnchorRow {
  id: number; day: number; up_to: number; count: number; total: string; root: string;
  tx_hash: string | null; status: string; error: string | null; created_at: number;
}

export class Repo {
  constructor(readonly db: Db) {}

  // ── Buyers ─────────────────────────────────────────────────────────────────
  createBuyer(b: NewBuyer, now = Date.now()): string {
    const id = newId("buy");
    this.db.prepare(
      `INSERT INTO buyers (id, company, website, contact_name, contact_email, country, category, use_case, created_at)
       VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?)`,
    ).run(id, b.company, b.website, b.contactName, b.contactEmail, b.country, b.category, b.useCase, now);
    const ins = this.db.prepare("INSERT OR IGNORE INTO allowlist (buyer_id, pattern, created_at) VALUES (?, ?, ?)");
    for (const p of b.patterns) ins.run(id, p, now);
    return id;
  }

  getBuyer(id: string): BuyerRow | null {
    return (this.db.prepare("SELECT * FROM buyers WHERE id = ?").get(id) as BuyerRow | undefined) ?? null;
  }

  listBuyers(status?: BuyerStatus): BuyerRow[] {
    return (status
      ? this.db.prepare("SELECT * FROM buyers WHERE status = ? ORDER BY created_at DESC").all(status)
      : this.db.prepare("SELECT * FROM buyers ORDER BY created_at DESC").all()) as unknown as BuyerRow[];
  }

  /** Review decision. Approving also approves the buyer's pending allowlist patterns. */
  reviewBuyer(id: string, status: Exclude<BuyerStatus, "pending">, note: string | null, now = Date.now()) {
    this.db.prepare("UPDATE buyers SET status = ?, review_note = ?, reviewed_at = ? WHERE id = ?").run(status, note, now, id);
    if (status === "approved") this.db.prepare("UPDATE allowlist SET status = 'approved' WHERE buyer_id = ? AND status = 'pending'").run(id);
  }

  allowlist(buyerId: string, status: "approved" | "pending" | "rejected" = "approved"): string[] {
    return (this.db.prepare("SELECT pattern FROM allowlist WHERE buyer_id = ? AND status = ? ORDER BY pattern").all(buyerId, status) as { pattern: string }[])
      .map((r) => r.pattern);
  }

  /** Issues an API key; the plaintext is returned once and only its hash is stored. */
  createApiKey(buyerId: string, now = Date.now()): { id: string; key: string; prefix: string } {
    const key = API_KEY_PREFIX + newSecret(24);
    const id = newId("key");
    const prefix = key.slice(0, API_KEY_PREFIX.length + 6);
    this.db.prepare("INSERT INTO api_keys (id, buyer_id, prefix, key_hash, created_at) VALUES (?, ?, ?, ?, ?)").run(id, buyerId, prefix, sha256(key), now);
    return { id, key, prefix };
  }

  /**
   * Replaces the API key `currentKey` with a new one, atomically: the old key stops working at once.
   * Returns null if `currentKey` is not a live key.
   */
  rotateApiKey(currentKey: string, now = Date.now()): { id: string; key: string; prefix: string } | null {
    return transaction(this.db, () => {
      const row = this.db.prepare("SELECT id, buyer_id FROM api_keys WHERE key_hash = ? AND revoked_at IS NULL").get(sha256(currentKey)) as { id: string; buyer_id: string } | undefined;
      if (!row) return null;
      this.revokeApiKey(row.id, now);
      return this.createApiKey(row.buyer_id, now);
    });
  }

  revokeApiKey(id: string, now = Date.now()) {
    this.db.prepare("UPDATE api_keys SET revoked_at = ? WHERE id = ? AND revoked_at IS NULL").run(now, id);
  }

  /** Looks up an approved buyer by API key (hash lookup; the key itself is never stored). */
  buyerByApiKey(key: string): BuyerRow | null {
    if (!key.startsWith(API_KEY_PREFIX)) return null;
    const row = this.db.prepare(
      `SELECT b.* FROM api_keys k JOIN buyers b ON b.id = k.buyer_id
       WHERE k.key_hash = ? AND k.revoked_at IS NULL`,
    ).get(sha256(key)) as BuyerRow | undefined;
    return row ?? null;
  }

  // ── Buyer balance (append-only ledger) ─────────────────────────────────────
  /** Current balance in shannons (the running total of the buyer's ledger). */
  buyerBalance(buyerId: string): bigint {
    const row = this.db.prepare("SELECT amount FROM buyer_balances WHERE buyer_id = ?").get(buyerId) as { amount: string } | undefined;
    return row ? BigInt(row.amount) : 0n;
  }

  /** Sum of all buyer balances (prepaid service not yet used). */
  totalBuyerBalances(): bigint {
    let total = 0n;
    for (const r of this.db.prepare("SELECT amount FROM buyer_balances").iterate() as Iterable<{ amount: string }>) total += BigInt(r.amount);
    return total;
  }

  /** Recomputes a balance from the full ledger. For audits and tests; billing uses buyerBalance(). */
  ledgerSum(buyerId: string): bigint {
    const rows = this.db.prepare("SELECT amount FROM buyer_ledger WHERE buyer_id = ?").all(buyerId) as { amount: string }[];
    return rows.reduce((sum, r) => sum + BigInt(r.amount), 0n);
  }

  /** Appends a ledger entry and updates the running balance atomically. Returns the new balance. */
  addLedgerEntry(buyerId: string, kind: "topup" | "usage" | "adjustment", amount: bigint, bytes = 0, ref: string | null = null, now = Date.now()): bigint {
    return transaction(this.db, () => {
      this.db.prepare("INSERT INTO buyer_ledger (buyer_id, kind, amount, bytes, ref, created_at) VALUES (?, ?, ?, ?, ?, ?)")
        .run(buyerId, kind, amount.toString(), bytes, ref, now);
      const balance = this.buyerBalance(buyerId) + amount;
      this.db.prepare(
        `INSERT INTO buyer_balances (buyer_id, amount, updated_at) VALUES (?, ?, ?)
         ON CONFLICT(buyer_id) DO UPDATE SET amount = excluded.amount, updated_at = excluded.updated_at`,
      ).run(buyerId, balance.toString(), now);
      return balance;
    });
  }

  // ── Payouts ────────────────────────────────────────────────────────────────
  /** All-time payout totals plus latency percentiles over the most recent `window` successful payments. */
  payoutStats(window = 1000): { paid: number; failed: number; amount: bigint; fees: bigint; p50: number | null; p95: number | null } {
    const counts = this.db.prepare("SELECT status, COUNT(*) AS n FROM payouts WHERE status != 'sending' GROUP BY status").all() as { status: string; n: number }[];
    const n = (st: string) => counts.find((c) => c.status === st)?.n ?? 0;
    let amount = 0n;
    let fees = 0n;
    for (const r of this.db.prepare("SELECT amount, fee FROM payouts WHERE status = 'success'").iterate() as Iterable<{ amount: string; fee: string | null }>) {
      amount += BigInt(r.amount);
      fees += BigInt(r.fee ?? "0");
    }
    const lat = (this.db.prepare("SELECT latency_ms AS l FROM payouts WHERE status = 'success' ORDER BY settled_at DESC LIMIT ?").all(window) as { l: number }[])
      .map((r) => r.l).sort((a, b) => a - b);
    const pct = (q: number) => (lat.length ? lat[Math.min(lat.length - 1, Math.floor(q * lat.length))]! : null);
    return { paid: n("success"), failed: n("failed"), amount, fees, p50: pct(0.5), p95: pct(0.95) };
  }

  // ── Sharers ────────────────────────────────────────────────────────────────
  /** Registers (or re-registers) a sharer and returns a fresh agent token. Old tokens stop working. */
  registerSharer(pubkey: string, country: string, now = Date.now()): string {
    const token = newSecret();
    this.db.prepare(
      `INSERT INTO sharers (pubkey, token_hash, country, created_at) VALUES (?, ?, ?, ?)
       ON CONFLICT(pubkey) DO UPDATE SET token_hash = excluded.token_hash, country = excluded.country`,
    ).run(pubkey, sha256(token), country, now);
    return token;
  }

  /** Returns the sharer if `token` is valid for `pubkey` and the sharer is active. */
  authenticateSharer(pubkey: string, token: string): SharerRow | null {
    const row = this.db.prepare("SELECT pubkey, token_hash, country, status, created_at, last_seen_at FROM sharers WHERE pubkey = ?").get(pubkey) as
      | (SharerRow & { token_hash: string })
      | undefined;
    if (!row || row.status !== "active" || !safeEqualHex(row.token_hash, sha256(token))) return null;
    const { token_hash: _omit, ...sharer } = row;
    return sharer;
  }

  touchSharer(pubkey: string, now = Date.now()) {
    this.db.prepare("UPDATE sharers SET last_seen_at = ? WHERE pubkey = ?").run(now, pubkey);
  }

  // ── Sessions ───────────────────────────────────────────────────────────────
  startSession(id: string, pubkey: string, country: string, now = Date.now()) {
    this.db.prepare("INSERT INTO sessions (id, sharer_pubkey, country, started_at) VALUES (?, ?, ?, ?)").run(id, pubkey, country, now);
  }

  endSession(id: string, reason: string, stats: { bytes: number; ticksPaid: number; earned: bigint }, now = Date.now()) {
    this.db.prepare("UPDATE sessions SET ended_at = ?, end_reason = ?, bytes = ?, ticks_paid = ?, earned = ? WHERE id = ? AND ended_at IS NULL")
      .run(now, reason, stats.bytes, stats.ticksPaid, stats.earned.toString(), id);
  }

  /** Marks sessions left open by a crash as ended (called at startup). */
  closeDanglingSessions(now = Date.now()): number {
    const r = this.db.prepare("UPDATE sessions SET ended_at = ?, end_reason = 'gateway restart' WHERE ended_at IS NULL").run(now);
    return Number(r.changes);
  }

  // ── Streams ────────────────────────────────────────────────────────────────
  openStream(s: { sessionId: string; buyerId: string; host: string; port: number; category: string; sharerPubkey?: string; rulebook?: string | null }, now = Date.now()): number {
    const r = this.db.prepare("INSERT INTO streams (session_id, buyer_id, host, port, category, opened_at, sharer_pubkey, rulebook) VALUES (?, ?, ?, ?, ?, ?, ?, ?)")
      .run(s.sessionId, s.buyerId, s.host, s.port, s.category, now, s.sharerPubkey ?? null, s.rulebook ?? null);
    return Number(r.lastInsertRowid);
  }

  /** Bytes of a sharer's streams opened since `since` and closed by `now` (what a daily cap counts). */
  bytesServed(pubkey: string, since: number, now = Date.now()): number {
    const r = this.db.prepare("SELECT COALESCE(SUM(bytes_up + bytes_down), 0) AS b FROM streams WHERE sharer_pubkey = ? AND opened_at >= ? AND closed_at IS NOT NULL AND closed_at <= ?")
      .get(pubkey, since, now) as { b: number };
    return Number(r.b);
  }

  closeStream(id: number, bytesUp: number, bytesDown: number, reason: string, now = Date.now()) {
    this.db.prepare("UPDATE streams SET closed_at = ?, bytes_up = ?, bytes_down = ?, close_reason = ? WHERE id = ?").run(now, bytesUp, bytesDown, reason, id);
  }

  // ── Sponsorships (testnet deposits for new sharer nodes) ─────────────────────
  sponsorshipsFor(pubkey: string): { status: string; tx_hash: string | null; created_at: number }[] {
    return this.db.prepare("SELECT status, tx_hash, created_at FROM sponsorships WHERE pubkey = ? ORDER BY id DESC").all(pubkey) as never;
  }

  sponsoredSince(since: number): { count: number; amount: bigint } {
    const r = this.db.prepare("SELECT COUNT(*) AS n, COALESCE(SUM(CAST(amount AS INTEGER)), 0) AS a FROM sponsorships WHERE status != 'failed' AND created_at >= ?").get(since) as { n: number; a: number | bigint };
    return { count: Number(r.n), amount: BigInt(r.a) };
  }

  recordSponsorship(s: { pubkey: string; lockArgs: string; amount: bigint; txHash: string | null; status: "sent" | "committed" | "failed"; error?: string }, now = Date.now()): number {
    const r = this.db.prepare("INSERT INTO sponsorships (pubkey, lock_args, amount, tx_hash, status, error, created_at) VALUES (?, ?, ?, ?, ?, ?, ?)")
      .run(s.pubkey, s.lockArgs, s.amount.toString(), s.txHash, s.status, s.error ?? null, now);
    return Number(r.lastInsertRowid);
  }

  updateSponsorship(id: number, status: "committed" | "failed", error: string | null = null) {
    this.db.prepare("UPDATE sponsorships SET status = ?, error = ? WHERE id = ?").run(status, error, id);
  }

  // ── Hub channels ───────────────────────────────────────────────────────────
  upsertHubChannel(c: { pubkey: string; fundingTx: string | null; amount: bigint; state: string; detail?: string | null }, now = Date.now()) {
    this.db.prepare(`INSERT INTO hub_channels (pubkey, funding_tx, amount, state, detail, updated_at) VALUES (?, ?, ?, ?, ?, ?)
      ON CONFLICT(pubkey) DO UPDATE SET funding_tx = COALESCE(excluded.funding_tx, hub_channels.funding_tx), amount = excluded.amount,
      state = excluded.state, detail = excluded.detail, updated_at = excluded.updated_at`)
      .run(c.pubkey, c.fundingTx, c.amount.toString(), c.state, c.detail ?? null, now);
  }

  // ── LocalView ──────────────────────────────────────────────────────────────
  recordLocalView(f: {
    id: string; buyerId: string | null; visitor: string | null; url: string; finalUrl: string | null; country: string; sharer: string | null;
    exitCountry: string | null; exitOrg: string | null; status: number | null; bytes: number; ms: number | null; cost: bigint; outcome: string;
  }, now = Date.now()) {
    this.db.prepare(`INSERT INTO localview_fetches (id, buyer_id, visitor, url, final_url, country, sharer, exit_country, exit_org, status, bytes, ms, cost, outcome, created_at)
      VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?)`)
      .run(f.id, f.buyerId, f.visitor, f.url, f.finalUrl, f.country, f.sharer, f.exitCountry, f.exitOrg, f.status, f.bytes, f.ms, f.cost.toString(), f.outcome, now);
  }

  /** Bytes a sandbox visitor has fetched since `since` (rate limit for the free demo). */
  localViewUsage(visitor: string, since: number): { fetches: number; bytes: number } {
    const r = this.db.prepare("SELECT COUNT(*) AS n, COALESCE(SUM(bytes), 0) AS b FROM localview_fetches WHERE visitor = ? AND created_at >= ?").get(visitor, since) as { n: number; b: number };
    return { fetches: Number(r.n), bytes: Number(r.b) };
  }

  localViewTotals(since: number): { fetches: number; bytes: number; cost: bigint } {
    const r = this.db.prepare("SELECT COUNT(*) AS n, COALESCE(SUM(bytes), 0) AS b, COALESCE(SUM(CAST(cost AS INTEGER)), 0) AS c FROM localview_fetches WHERE created_at >= ? AND outcome = 'ok'").get(since) as { n: number; b: number; c: number | bigint };
    return { fetches: Number(r.n), bytes: Number(r.b), cost: BigInt(r.c) };
  }

  /** Successful payouts on a session since `since` (LocalView shows them as proof of payment). */
  payoutsSince(sessionId: string, since: number, limit = 20): { payment_hash: string; amount: string; fee: string | null; latency_ms: number | null; settled_at: number | null }[] {
    return this.db.prepare("SELECT payment_hash, amount, fee, latency_ms, settled_at FROM payouts WHERE session_id = ? AND status = 'success' AND created_at >= ? ORDER BY created_at LIMIT ?")
      .all(sessionId, since, limit) as never;
  }

  // ── Receipts, rulebooks, anchors (public ledger) ─────────────────────────────
  setPreimage(paymentHash: string, preimage: string) {
    this.db.prepare("UPDATE payouts SET preimage = ? WHERE payment_hash = ?").run(preimage, paymentHash);
  }

  /** Settled payouts that have no preimage recorded yet (paid before receipts existed). */
  payoutsMissingPreimage(limit: number): string[] {
    return (this.db.prepare("SELECT payment_hash FROM payouts WHERE status = 'success' AND preimage IS NULL ORDER BY settled_at LIMIT ?").all(limit) as { payment_hash: string }[]).map((r) => r.payment_hash);
  }

  /** Receipts settled in [from, to], oldest first, `after` = "settledAt:paymentHash" cursor. */
  /** Settled payouts up to `upTo` whose preimage is still missing (an anchor must wait for them). */
  missingPreimagesUpTo(upTo: number): number {
    return Number((this.db.prepare("SELECT COUNT(*) AS n FROM payouts WHERE status = 'success' AND preimage IS NULL AND settled_at <= ?").get(upTo) as { n: number }).n);
  }

  receipts(o: { from?: number; to?: number; after?: { at: number; hash: string } | null; limit: number }): ReceiptRow[] {
    const from = o.from ?? 0;
    const to = o.to ?? Number.MAX_SAFE_INTEGER;
    const a = o.after ?? { at: -1, hash: "" };
    return this.db.prepare(`SELECT payment_hash, preimage, amount, fee, sharer_pubkey, country, seq, latency_ms, settled_at FROM payouts
      WHERE status = 'success' AND preimage IS NOT NULL AND settled_at >= ? AND settled_at <= ? AND (settled_at > ? OR (settled_at = ? AND payment_hash > ?))
      ORDER BY settled_at, payment_hash LIMIT ?`).all(from, to, a.at, a.at, a.hash, o.limit) as never;
  }

  recentReceipts(limit: number): ReceiptRow[] {
    return this.db.prepare(`SELECT payment_hash, preimage, amount, fee, sharer_pubkey, country, seq, latency_ms, settled_at FROM payouts
      WHERE status = 'success' AND preimage IS NOT NULL ORDER BY settled_at DESC, payment_hash DESC LIMIT ?`).all(limit) as never;
  }

  receiptTotals(): { receipts: number; amount: bigint; fees: bigint; sharers: number; pending: number; first: number | null; last: number | null } {
    const r = this.db.prepare(`SELECT COUNT(*) AS n, COALESCE(SUM(CAST(amount AS INTEGER)), 0) AS a, COALESCE(SUM(CAST(COALESCE(fee, '0') AS INTEGER)), 0) AS f,
      COUNT(DISTINCT sharer_pubkey) AS s, MIN(settled_at) AS first, MAX(settled_at) AS last FROM payouts WHERE status = 'success' AND preimage IS NOT NULL`).get() as { n: number; a: number | bigint; f: number | bigint; s: number; first: number | null; last: number | null };
    const pending = this.db.prepare("SELECT COUNT(*) AS n FROM payouts WHERE status = 'success' AND preimage IS NULL").get() as { n: number };
    return { receipts: Number(r.n), amount: BigInt(r.a), fees: BigInt(r.f), sharers: Number(r.s), pending: Number(pending.n), first: r.first, last: r.last };
  }

  receipt(paymentHash: string): ReceiptRow | null {
    return (this.db.prepare(`SELECT payment_hash, preimage, amount, fee, sharer_pubkey, country, seq, latency_ms, settled_at FROM payouts
      WHERE payment_hash = ? AND status = 'success' AND preimage IS NOT NULL`).get(paymentHash) as ReceiptRow | undefined) ?? null;
  }

  recordRulebook(r: { outPoint: string; pubkey: string; lockArgs: string; data: string }, now = Date.now()) {
    this.db.prepare("INSERT OR IGNORE INTO rulebooks (out_point, sharer_pubkey, lock_args, data, first_seen_at) VALUES (?, ?, ?, ?, ?)").run(r.outPoint, r.pubkey, r.lockArgs, r.data, now);
  }

  rulebooks(): { out_point: string; sharer_pubkey: string; lock_args: string; data: string; first_seen_at: number }[] {
    return this.db.prepare("SELECT out_point, sharer_pubkey, lock_args, data, first_seen_at FROM rulebooks ORDER BY first_seen_at DESC").all() as never;
  }

  /** Streams for the public ledger: no buyer, the host only as a keyed hash. */
  publicStreams(afterId: number, limit: number): { id: number; sharer_pubkey: string | null; category: string; opened_at: number; closed_at: number | null; bytes: number; rulebook: string | null; host: string }[] {
    return this.db.prepare(`SELECT id, sharer_pubkey, category, opened_at, closed_at, bytes_up + bytes_down AS bytes, rulebook, host FROM streams
      WHERE id > ? AND closed_at IS NOT NULL ORDER BY id LIMIT ?`).all(afterId, limit) as never;
  }

  streamTotals(): { streams: number; underRulebook: number } {
    const r = this.db.prepare("SELECT COUNT(*) AS n, COUNT(rulebook) AS r FROM streams WHERE closed_at IS NOT NULL").get() as { n: number; r: number };
    return { streams: Number(r.n), underRulebook: Number(r.r) };
  }

  insertAnchor(a: { day: number; upTo: number; count: number; total: bigint; root: string }, now = Date.now()): number {
    return Number(this.db.prepare("INSERT INTO anchors (day, up_to, count, total, root, status, created_at) VALUES (?, ?, ?, ?, ?, 'sending', ?)")
      .run(a.day, a.upTo, a.count, a.total.toString(), a.root, now).lastInsertRowid);
  }

  updateAnchor(id: number, u: { txHash?: string; status: "sending" | "committed" | "failed"; error?: string }) {
    this.db.prepare("UPDATE anchors SET tx_hash = COALESCE(?, tx_hash), status = ?, error = ? WHERE id = ?").run(u.txHash ?? null, u.status, u.error ?? null, id);
  }

  anchors(limit = 60): AnchorRow[] {
    return this.db.prepare("SELECT id, day, up_to, count, total, root, tx_hash, status, error, created_at FROM anchors ORDER BY id DESC LIMIT ?").all(limit) as never;
  }

  latestAnchor(day: number): AnchorRow | null {
    return (this.db.prepare("SELECT id, day, up_to, count, total, root, tx_hash, status, error, created_at FROM anchors WHERE day = ? AND status != 'failed' ORDER BY id DESC LIMIT 1").get(day) as AnchorRow | undefined) ?? null;
  }

  /** The built-in buyer that LocalView's free sandbox bills to (the operator pays its sharers). */
  ensureSandboxBuyer(now = Date.now()): string {
    const id = "buyer_localview_sandbox";
    this.db.prepare(`INSERT OR IGNORE INTO buyers (id, company, website, contact_name, contact_email, country, category, use_case, status, created_at, reviewed_at)
      VALUES (?, 'LocalView sandbox', 'https://perbyte.local', 'PerByte operator', 'sandbox@perbyte.local', 'SG', 'market_research',
      'Free LocalView demo fetches, paid for by the operator and capped per visitor.', 'approved', ?, ?)`).run(id, now, now);
    return id;
  }
}
