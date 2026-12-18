// Pays sharers' per-tick invoices from the gateway's Fiber node.
//
// Every invoice is checked before paying:
//   - it decodes, and its payment hash and amount match what the agent announced
//   - the amount is exactly the agreed price per tick
//   - PayGuard agrees the gateway has relayed enough bytes on this session to owe it
// Invoices the guard is not ready to pay (agent invoicing ahead of traffic) wait in a queue
// and are re-checked as bytes flow.
import type { FiberClient, Hash256, PaymentResult } from "@perbyte/fiber";
import { FiberRpcError, hexToBigInt, toHex, waitForPayment } from "@perbyte/fiber";
import type { Db } from "./db/index.ts";
import type { SharerSession } from "./tunnel/session.ts";
import type { Logger } from "./log.ts";

/** The subset of FiberClient the paymaster uses (lets tests supply a fake node). */
export type PayerNode = Pick<FiberClient, "parseInvoice" | "sendPayment" | "getPayment">;

export interface PaymasterOptions {
  /** Maximum routing fee per tick payment, in shannons. */
  maxFeePerTick?: bigint;
  /** Give up on a payment after this long. */
  paymentTimeoutMs?: number;
  /** How often queued invoices are re-checked against traffic. */
  recheckMs?: number;
  /**
   * Tick payments in flight at once per sharer. Payments to one sharer share one channel: sent
   * together (the prepaid ticks on reconnect) they queue on its commitment rounds and each takes
   * 3–5 s, so one at a time settles every tick sooner and no slower overall.
   */
  maxInflightPerSharer?: number;
}

interface Pending {
  seq: number;
  invoice: string;
  paymentHash: string;
  amount: bigint;
  receivedAt: number;
  attempts: number;
  notBefore: number;
}

/** A failed payment is retried this many times (routing hiccups are usually transient). */
const MAX_ATTEMPTS = 6; // backoff 0.5 s, 1, 2, 4, 8: about 15 s for a route to appear
/** Fiber reports "no route yet" as an RPC error; right after a sharer's node reconnects to the hub the
 * channel update can take seconds to reach this node, so these are worth retrying. */
const ROUTE_NOT_READY = /build (payment )?route|no path found|PathFind/i;
const NO_PATH = /no path found/i;

export interface PayoutStats {
  paid: number;
  failed: number;
  refused: number;
  latencyMs: number[];
}

export class Paymaster {
  readonly stats: PayoutStats = { paid: 0, failed: 0, refused: 0, latencyMs: [] };
  private readonly queues = new Map<string, Pending[]>();
  private readonly timer: NodeJS.Timeout;
  private readonly maxFee: bigint;
  private readonly timeoutMs: number;
  private readonly maxInflight: number;
  /** Tick payments in flight per session. */
  private readonly busy = new Map<string, number>();

  constructor(private readonly node: PayerNode, private readonly db: Db, private readonly log: Logger, opts: PaymasterOptions = {}) {
    this.maxFee = opts.maxFeePerTick ?? 100_000n;
    this.timeoutMs = opts.paymentTimeoutMs ?? 30_000;
    this.maxInflight = Math.max(1, opts.maxInflightPerSharer ?? 1);
    void this.reconcile();
    this.timer = setInterval(() => this.recheckAll(), opts.recheckMs ?? 50);
    this.timer.unref();
  }

  private readonly sessions = new Map<string, SharerSession>();

  /** Starts paying for a session's invoices. */
  watch(session: SharerSession) {
    this.sessions.set(session.id, session);
    this.queues.set(session.id, []);
    session.on("invoice", (inv) => void this.onInvoice(session, { ...inv, receivedAt: Date.now(), attempts: 0, notBefore: 0 }));
    session.on("closed", () => {
      this.sessions.delete(session.id);
      // A tick waiting for a retry is never sent once its session is gone: record it as failed
      // rather than leaving it "sending" forever.
      for (const p of this.queues.get(session.id) ?? []) {
        if (p.attempts > 0) this.db.prepare("UPDATE payouts SET status = 'failed', error = COALESCE(error, '') || ' (sharer disconnected before a retry)', settled_at = ? WHERE payment_hash = ? AND status = 'sending'").run(Date.now(), p.paymentHash);
      }
      this.queues.delete(session.id);
    });
  }

  private closing = false;
  private readonly inflight = new Set<Promise<void>>();
  /**
   * Sharers paid through their hub as a trampoline instead of by hop hint. fnn keeps a persistent
   * payment history: once a hop into a private channel fails (a sharer that went offline in the
   * middle of a payment), the gateway node refuses to route through that hint for hours ("no path
   * found"), even after the sharer is back, and no RPC clears it. A trampoline payment hands the
   * last hop to the hub, which routes over its own channel, so that stale history never applies.
   */
  private readonly viaTrampoline = new Set<string>();

  /**
   * Settles payouts left "sending" by an earlier run (a restart mid-payment): asks the node how each
   * one ended. Unknown or unfinished payments are recorded as failed; the sharer re-invoices.
   */
  private async reconcile() {
    const stuck = this.db.prepare("SELECT payment_hash FROM payouts WHERE status = 'sending' AND created_at < ?").all(Date.now() - this.timeoutMs) as { payment_hash: string }[];
    for (const { payment_hash } of stuck) {
      let r: PaymentResult | null = null;
      try { r = await this.node.getPayment(payment_hash as Hash256); } catch { /* unknown to the node */ }
      if (this.closing) return;
      if (r?.status === "Success") {
        this.db.prepare("UPDATE payouts SET status = 'success', fee = ?, preimage = COALESCE(preimage, ?), settled_at = ? WHERE payment_hash = ? AND status = 'sending'")
          .run(hexToBigInt(r.fee).toString(), r.payment_preimage ?? null, Date.now(), payment_hash);
      } else if (r?.status !== "Inflight" && r?.status !== "Created") {
        this.db.prepare("UPDATE payouts SET status = 'failed', error = ?, settled_at = ? WHERE payment_hash = ? AND status = 'sending'")
          .run(String(r?.failed_error ?? "not sent before the gateway restarted").slice(0, 500), Date.now(), payment_hash);
      }
    }
    if (stuck.length) this.log.info({ count: stuck.length }, "reconciled payouts left sending by an earlier run");
  }

  private async onInvoice(session: SharerSession, p: Pending) {
    if (this.closing) return;
    const expected = BigInt(session.terms.pricePerTick);
    if (p.amount !== expected) return this.refuse(session, p, `amount ${p.amount} != agreed price ${expected}`, true);
    let decoded;
    try {
      decoded = await this.node.parseInvoice(p.invoice);
    } catch (err) {
      return this.refuse(session, p, `invoice does not decode: ${(err as Error).message}`, true);
    }
    if (decoded.data.payment_hash.toLowerCase() !== p.paymentHash.toLowerCase()) return this.refuse(session, p, "payment hash mismatch", true);
    if (decoded.amount == null || hexToBigInt(decoded.amount) !== expected) return this.refuse(session, p, "invoice amount mismatch", true);
    if (decoded.currency !== session.terms.currency) return this.refuse(session, p, `wrong currency ${decoded.currency}`, true);
    this.queues.get(session.id)?.push(p);
    this.drain(session);
  }

  private recheckAll() {
    for (const s of this.sessions.values()) this.drain(s);
  }

  /** Pays every queued invoice the guard currently allows, oldest first. */
  private drain(session: SharerSession) {
    const q = this.queues.get(session.id);
    if (!q || q.length === 0 || this.closing) return;
    // A browser sharer's channel may still be opening: hold its invoices until there is a route.
    if (session.liquidity !== "ready") return;
    q.sort((a, b) => a.seq - b.seq);
    const now = Date.now();
    for (let i = 0; i < q.length; ) {
      const p = q[i]!;
      if (p.notBefore > now) { i++; continue; } // backing off; don't block newer invoices
      const verdict = session.guard.check(p.seq);
      if (!verdict.pay) {
        if (verdict.retry) return; // allowance is count-based: nothing later is payable either
        q.splice(i, 1);
        this.refuse(session, p, verdict.reason, false);
        continue;
      }
      if ((this.busy.get(session.id) ?? 0) >= this.maxInflight) return;
      q.splice(i, 1);
      session.guard.recordPaid(p.seq);
      this.busy.set(session.id, (this.busy.get(session.id) ?? 0) + 1);
      const job = this.pay(session, p).catch((err) => {
        // Only reachable if the database went away mid-payment (shutdown past the grace period).
        this.log.error({ err, session: session.id, seq: p.seq, paymentHash: p.paymentHash }, "could not record tick payment outcome");
      });
      this.inflight.add(job);
      void job.finally(() => {
        this.inflight.delete(job);
        const n = (this.busy.get(session.id) ?? 1) - 1;
        if (n > 0) this.busy.set(session.id, n); else this.busy.delete(session.id);
        this.drain(session);
      });
    }
  }

  private async send(session: SharerSession, p: Pending) {
    const base = { invoice: p.invoice, max_fee_amount: toHex(this.maxFee), timeout: toHex(Math.ceil(this.timeoutMs / 1000)) };
    const hub = session.hopHints[0]?.pubkey;
    if (!hub) return this.node.sendPayment(base);
    const trampoline = () => this.node.sendPayment({ ...base, trampoline_hops: [hub] });
    if (this.viaTrampoline.has(session.pubkey)) return trampoline();
    try {
      // A browser sharer sits behind a private hub channel the network graph does not know.
      return await this.node.sendPayment({ ...base, hop_hints: session.hopHints });
    } catch (err) {
      if (!(err instanceof FiberRpcError) || !NO_PATH.test(err.message)) throw err;
      const sent = await trampoline();
      this.viaTrampoline.add(session.pubkey);
      this.log.info({ sharer: session.pubkey.slice(0, 12) }, "hop hint refused by the node's route history; paying through the hub as a trampoline");
      return sent;
    }
  }

  private async pay(session: SharerSession, p: Pending) {
    const started = Date.now();
    this.db.prepare(
      "INSERT OR IGNORE INTO payouts (payment_hash, session_id, sharer_pubkey, seq, amount, status, created_at) VALUES (?, ?, ?, ?, ?, 'sending', ?)",
    ).run(p.paymentHash, session.id, session.pubkey, p.seq, p.amount.toString(), started);
    let result: PaymentResult;
    /** RPC-level rejections (invoice cancelled, expired, already paid) are final; routing failures, including
     * "no route yet" reported as an RPC error, are retried. */
    let retryable = true;
    try {
      const sent = await this.send(session, p);
      result = sent.status === "Success" || sent.status === "Failed"
        ? sent
        : await waitForPayment(this.node as FiberClient, sent.payment_hash, { timeoutMs: this.timeoutMs, intervalMs: 20 });
    } catch (err) {
      retryable = !(err instanceof FiberRpcError) || ROUTE_NOT_READY.test((err as Error).message);
      result = { payment_hash: p.paymentHash as Hash256, status: "Failed", failed_error: (err as Error).message, fee: "0x0", created_at: "0x0", last_updated_at: "0x0" };
    }
    const latencyMs = Date.now() - started;
    if (result.status === "Success") {
      const fee = hexToBigInt(result.fee);
      // The preimage is the receipt: proof the sharer's node released it, so it was paid. If fnn's
      // answer lacks it, the receipt book fetches it from get_payment shortly after.
      this.db.prepare("UPDATE payouts SET status = 'success', fee = ?, latency_ms = ?, settled_at = ?, preimage = ?, country = ? WHERE payment_hash = ?")
        .run(fee.toString(), latencyMs, Date.now(), result.payment_preimage ?? null, session.country ?? null, p.paymentHash);
      session.earned += p.amount;
      this.stats.paid += 1;
      this.stats.latencyMs.push(latencyMs);
      if (this.stats.latencyMs.length > 1000) this.stats.latencyMs.shift();
      session.send({ type: "paid", seq: p.seq, paymentHash: p.paymentHash, latencyMs });
    } else {
      session.guard.release(p.seq);
      const error = String(result.failed_error ?? "unknown").slice(0, 500);
      p.attempts += 1;
      const queue = this.queues.get(session.id);
      if (retryable && p.attempts < MAX_ATTEMPTS && queue) {
        p.notBefore = Date.now() + 250 * 2 ** p.attempts;
        queue.push(p);
        this.db.prepare("UPDATE payouts SET error = ? WHERE payment_hash = ?").run(error, p.paymentHash);
        this.log.info({ session: session.id, seq: p.seq, attempt: p.attempts, error }, "tick payment failed; retrying");
        return;
      }
      this.db.prepare("UPDATE payouts SET status = 'failed', error = ?, latency_ms = ?, settled_at = ? WHERE payment_hash = ?")
        .run(error, latencyMs, Date.now(), p.paymentHash);
      this.stats.failed += 1;
      this.log.warn({ session: session.id, seq: p.seq, error }, "tick payment failed; giving up (sharer will re-invoice)");
    }
  }

  private refuse(session: SharerSession, p: Pending, reason: string, suspicious: boolean) {
    this.stats.refused += 1;
    const entry = { session: session.id, sharer: session.pubkey.slice(0, 12), seq: p.seq, reason };
    if (suspicious) this.log.warn(entry, "refused invoice");
    else this.log.debug(entry, "refused invoice");
  }

  /**
   * Stops paying new invoices and waits (up to `graceMs`) for payments already sent, so their
   * outcome is recorded before the database closes. A payment is never abandoned mid-flight silently.
   */
  async close(graceMs = this.timeoutMs): Promise<void> {
    this.closing = true;
    clearInterval(this.timer);
    if (this.inflight.size === 0) return;
    this.log.info({ inflight: this.inflight.size }, "waiting for in-flight tick payments");
    let timer: NodeJS.Timeout | undefined;
    await Promise.race([
      Promise.allSettled([...this.inflight]),
      new Promise<void>((r) => { timer = setTimeout(r, graceMs); }),
    ]);
    clearTimeout(timer);
    if (this.inflight.size > 0) this.log.warn({ inflight: this.inflight.size }, "shutting down with tick payments still in flight");
  }
}
