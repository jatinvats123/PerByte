// The public receipt ledger: fills in preimages fnn did not return at settle time, builds each
// day's Merkle root and anchors it in the operator's CKB cell.
import { merkleProof, orderReceipts, receiptLeaf, summarize, encodeAnchor, utcDay, utcDayStart, type Receipt } from "@perbyte/protocol";
import type { FiberClient, Hash256 } from "@perbyte/fiber";
import type { AnchorWriter } from "./chain.ts";
import type { Repo, ReceiptRow } from "./repo.ts";
import type { Logger } from "./log.ts";

const DAY = 86_400_000;
const SETTLE_MARGIN_MS = 2 * 60_000;
export const toReceipt = (r: ReceiptRow): Receipt => ({ paymentHash: r.payment_hash, preimage: r.preimage, amount: r.amount, sharer: r.sharer_pubkey, settledAt: r.settled_at });

export class ReceiptBook {
  private timers: NodeJS.Timeout[] = [];
  private anchoring = false;

  constructor(
    private readonly repo: Repo,
    private readonly node: Pick<FiberClient, "getPayment">,
    private readonly writer: AnchorWriter | null,
    private readonly log: Logger,
    private readonly opts: { anchorEveryMs: number; backfillEveryMs?: number; commitTimeoutMs?: number },
  ) {}

  start() {
    const backfill = setInterval(() => void this.backfill(), this.opts.backfillEveryMs ?? 15_000);
    backfill.unref();
    this.timers.push(backfill);
    void this.backfill();
    if (this.writer && this.opts.anchorEveryMs > 0) {
      const t = setInterval(() => void this.anchorDue().catch((err) => this.log.warn({ err: (err as Error).message }, "anchoring failed")), this.opts.anchorEveryMs);
      t.unref();
      this.timers.push(t);
    }
  }

  stop() { for (const t of this.timers) clearInterval(t); }

  /** Asks the gateway's node for preimages of settled payouts that lack one. */
  async backfill(limit = 200): Promise<number> {
    let filled = 0;
    for (const hash of this.repo.payoutsMissingPreimage(limit)) {
      try {
        const p = await this.node.getPayment(hash as Hash256);
        if (p.status === "Success" && p.payment_preimage) { this.repo.setPreimage(hash, p.payment_preimage); filled++; }
      } catch (err) {
        this.log.debug({ hash, err: (err as Error).message }, "no preimage from get_payment");
      }
    }
    if (filled) this.log.info({ filled }, "receipt preimages filled in");
    return filled;
  }

  /** Every receipt of a UTC day settled by `upTo`, in Merkle order. */
  dayReceipts(day: number, upTo = Number.MAX_SAFE_INTEGER): Receipt[] {
    const from = utcDayStart(day);
    const to = Math.min(from + DAY - 1, upTo);
    const out: Receipt[] = [];
    let after: { at: number; hash: string } | null = null;
    for (;;) {
      const rows = this.repo.receipts({ from, to, after, limit: 5000 });
      out.push(...rows.map(toReceipt));
      if (rows.length < 5000) break;
      const last = rows[rows.length - 1]!;
      after = { at: last.settled_at, hash: last.payment_hash };
    }
    return orderReceipts(out);
  }

  /** Merkle proof for one receipt against its day's latest committed anchor (or today's live root). */
  proof(paymentHash: string) {
    const row = this.repo.receipt(paymentHash);
    if (!row) return null;
    const day = utcDay(row.settled_at);
    const anchor = this.repo.anchors(200).find((a) => a.day === day && a.status === "committed" && a.up_to >= row.settled_at) ?? null;
    const receipts = this.dayReceipts(day, anchor?.up_to);
    const index = receipts.findIndex((r) => r.paymentHash === paymentHash);
    const leaves = receipts.map(receiptLeaf);
    const s = summarize(day, anchor?.up_to ?? Date.now(), receipts);
    return { receipt: toReceipt(row), day, index, proof: merkleProof(leaves, index), root: s.root, anchor };
  }

  /** Anchors today so far, and the final root of yesterday if it changed since its last anchor. */
  async anchorDue(now = Date.now()) {
    const today = utcDay(now);
    const yesterday = utcDay(now - DAY);
    const yLast = this.repo.latestAnchor(yesterday);
    if (!yLast || yLast.up_to < utcDayStart(today) - 1) await this.anchor(yesterday, utcDayStart(today) - 1);
    // Leave a margin so receipts whose preimage is still being fetched land before the cut-off.
    await this.anchor(today, now - SETTLE_MARGIN_MS);
  }

  /** Anchors the root of `day` up to `upTo`, unless nothing changed since its last anchor. */
  async anchor(day: number, upTo: number): Promise<{ skipped: true; reason: string } | { skipped: false; txHash: string; count: number; root: string }> {
    if (!this.writer) return { skipped: true, reason: "no operator wallet configured" };
    if (this.anchoring) return { skipped: true, reason: "an anchor is already being written" };
    this.anchoring = true;
    try {
      const receipts = this.dayReceipts(day, upTo);
      const s = summarize(day, upTo, receipts);
      const last = this.repo.latestAnchor(day);
      if (s.count === 0) return { skipped: true, reason: "no receipts" };
      if (this.repo.missingPreimagesUpTo(upTo) > 0) return { skipped: true, reason: "some receipts in range still await their preimage" };
      if (last && last.root === s.root) return { skipped: true, reason: "unchanged since last anchor" };
      const id = this.repo.insertAnchor(s);
      try {
        const txHash = await this.writer.writeAnchor(encodeAnchor(s));
        this.repo.updateAnchor(id, { txHash, status: "sending" });
        this.log.info({ day, count: s.count, root: s.root, txHash }, "receipt root sent to CKB");
        void this.writer.waitCommitted(txHash, this.opts.commitTimeoutMs ?? 10 * 60_000).then(
          () => { this.repo.updateAnchor(id, { status: "committed" }); this.log.info({ day, txHash }, "receipt root committed"); },
          (err) => this.repo.updateAnchor(id, { status: "failed", error: (err as Error).message }),
        );
        return { skipped: false, txHash, count: s.count, root: s.root };
      } catch (err) {
        this.repo.updateAnchor(id, { status: "failed", error: (err as Error).message.slice(0, 300) });
        throw err;
      }
    } finally {
      this.anchoring = false;
    }
  }
}
