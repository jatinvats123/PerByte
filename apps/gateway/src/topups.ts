// Buyer top-ups: the gateway's Fiber node issues an invoice, the buyer pays it from any Fiber
// wallet, and the balance is credited once our node reports the invoice Paid.
import type { FiberClient, Currency, Hash256 } from "@perbyte/fiber";
import { toHex } from "@perbyte/fiber";
import type { Repo } from "./repo.ts";
import type { Logger } from "./log.ts";
import { transaction } from "./db/index.ts";

export type InvoiceNode = Pick<FiberClient, "newInvoice" | "getInvoice">;

export interface TopupRow {
  payment_hash: string;
  buyer_id: string;
  amount: string;
  invoice: string;
  status: "open" | "paid" | "expired" | "cancelled";
  created_at: number;
  expires_at: number;
  paid_at: number | null;
}

export const MIN_TOPUP = 100n * 100_000_000n; // 100 CKB
export const MAX_TOPUP = 100_000n * 100_000_000n;

export class TopupDesk {
  private readonly timer: NodeJS.Timeout;
  private polling = false;

  constructor(
    private readonly node: InvoiceNode,
    private readonly repo: Repo,
    private readonly currency: Currency,
    private readonly log: Logger,
    private readonly expirySeconds = 3_600,
    pollMs = 1_000,
  ) {
    this.timer = setInterval(() => void this.poll(), pollMs);
    this.timer.unref();
  }

  async create(buyerId: string, amount: bigint, now = Date.now()): Promise<TopupRow> {
    if (amount < MIN_TOPUP || amount > MAX_TOPUP) throw new RangeError(`top-up must be between ${MIN_TOPUP} and ${MAX_TOPUP} shannons`);
    const res = await this.node.newInvoice({
      amount: toHex(amount),
      currency: this.currency,
      description: `PerByte balance top-up for ${buyerId}`,
      expiry: toHex(this.expirySeconds),
      hash_algorithm: "sha256",
    });
    const row: TopupRow = {
      payment_hash: res.invoice.data.payment_hash,
      buyer_id: buyerId,
      amount: amount.toString(),
      invoice: res.invoice_address,
      status: "open",
      created_at: now,
      expires_at: now + this.expirySeconds * 1000,
      paid_at: null,
    };
    this.repo.db.prepare("INSERT INTO topups (payment_hash, buyer_id, amount, invoice, status, created_at, expires_at) VALUES (?, ?, ?, ?, 'open', ?, ?)")
      .run(row.payment_hash, buyerId, row.amount, row.invoice, row.created_at, row.expires_at);
    return row;
  }

  get(paymentHash: string, buyerId: string): TopupRow | null {
    return (this.repo.db.prepare("SELECT * FROM topups WHERE payment_hash = ? AND buyer_id = ?").get(paymentHash, buyerId) as TopupRow | undefined) ?? null;
  }

  list(buyerId: string, limit = 20): TopupRow[] {
    return this.repo.db.prepare("SELECT * FROM topups WHERE buyer_id = ? ORDER BY created_at DESC LIMIT ?").all(buyerId, limit) as unknown as TopupRow[];
  }

  /** Checks every open top-up against the node; credits paid ones exactly once. */
  async poll(): Promise<void> {
    if (this.polling) return;
    this.polling = true;
    try {
      const open = this.repo.db.prepare("SELECT * FROM topups WHERE status = 'open'").all() as unknown as TopupRow[];
      for (const t of open) {
        let status: string;
        try {
          status = (await this.node.getInvoice(t.payment_hash as Hash256)).status;
        } catch (err) {
          this.log.debug({ err: (err as Error).message, hash: t.payment_hash }, "top-up check failed");
          continue;
        }
        if (status === "Paid") this.credit(t);
        else if (status === "Expired" || status === "Cancelled") {
          this.repo.db.prepare("UPDATE topups SET status = ? WHERE payment_hash = ? AND status = 'open'").run(status === "Expired" ? "expired" : "cancelled", t.payment_hash);
        }
      }
    } finally {
      this.polling = false;
    }
  }

  private credit(t: TopupRow) {
    transaction(this.repo.db, () => {
      const r = this.repo.db.prepare("UPDATE topups SET status = 'paid', paid_at = ? WHERE payment_hash = ? AND status = 'open'").run(Date.now(), t.payment_hash);
      if (Number(r.changes) !== 1) return; // already credited
      this.repo.addLedgerEntry(t.buyer_id, "topup", BigInt(t.amount), 0, t.payment_hash);
    });
    this.log.info({ buyer: t.buyer_id, amount: t.amount }, "top-up paid");
  }

  close() {
    clearInterval(this.timer);
  }
}
