// Turns the SharerLedger into real Fiber invoices on the sharer's own node.
//
// The agent never trusts the gateway's word that a tick was paid: a "paid" message only
// triggers an immediate get_invoice check. A tick counts as paid when *our* node reports
// the invoice Paid, i.e. the funds are in our channel.
import { EventEmitter } from "node:events";
import { FiberClient, toHex, type Hash256 } from "@perbyte/fiber";
import type { PaymentTerms, SharerLedger } from "@perbyte/protocol";
import type { AgentStore } from "./store.ts";
import type { Logger } from "./log.ts";

export interface BillingEvents {
  /** A new invoice to forward to the gateway. */
  invoice: [{ seq: number; invoice: string; paymentHash: string; amount: bigint }];
  /** Our node confirmed payment of tick `seq`. */
  paid: [{ seq: number; paymentHash: string; msSinceIssued: number }];
  error: [Error];
}

interface Outstanding {
  seq: number;
  paymentHash: Hash256;
  issuedAt: number;
  checking: boolean;
}

const POLL_MS = 120;
/**
 * An invoice that is due (we are paused waiting for it) but still unpaid after this long is
 * cancelled and re-issued. The gateway retries a failed payment for ~8 s; past that it has given
 * up on this invoice, and waiting for the natural expiry would stall the session for minutes.
 */
const DEFAULT_STALE_DUE_MS = 15_000;

export interface BillingOptions {
  expirySeconds: number;
  staleDueMs?: number;
}

export class BillingDesk extends EventEmitter<BillingEvents> {
  private readonly outstanding = new Map<Hash256, Outstanding>();
  private readonly timer: NodeJS.Timeout;
  private issuing = false;
  private stopped = false;

  constructor(
    private readonly fiber: FiberClient,
    private readonly ledger: SharerLedger,
    private readonly terms: PaymentTerms,
    private readonly sessionId: string,
    private readonly store: AgentStore,
    private readonly opts: BillingOptions,
    private readonly log: Logger,
  ) {
    super();
    this.timer = setInterval(() => void this.poll(), POLL_MS);
  }

  /** Issues as many invoices as the ledger asks for. Safe to call often; never runs concurrently. */
  async topUp(): Promise<void> {
    if (this.issuing || this.stopped) return;
    this.issuing = true;
    try {
      while (!this.stopped && this.ledger.invoicesNeeded() > 0) {
        const seq = this.ledger.nextSeq();
        const amount = BigInt(this.terms.pricePerTick);
        const res = await this.fiber.newInvoice({
          amount: toHex(amount),
          currency: this.terms.currency,
          description: `PerByte bandwidth tick ${seq} (${this.terms.tickBytes} bytes), session ${this.sessionId}`,
          expiry: toHex(this.opts.expirySeconds),
          hash_algorithm: "sha256",
        });
        const paymentHash = res.invoice.data.payment_hash;
        this.outstanding.set(paymentHash, { seq, paymentHash, issuedAt: Date.now(), checking: false });
        this.store.invoiceIssued({ paymentHash, sessionId: this.sessionId, seq, amount, invoice: res.invoice_address });
        this.emit("invoice", { seq, invoice: res.invoice_address, paymentHash, amount });
      }
    } catch (err) {
      this.emit("error", err as Error);
    } finally {
      this.issuing = false;
    }
  }

  /** Gateway says it paid: check right away instead of waiting for the next poll. */
  hint(paymentHash: string) {
    const o = this.outstanding.get(paymentHash as Hash256);
    if (o) void this.check(o);
  }

  private async poll() {
    if (this.stopped) return;
    await Promise.all([...this.outstanding.values()].map((o) => this.check(o)));
  }

  private async check(o: Outstanding) {
    if (o.checking || this.stopped) return;
    o.checking = true;
    try {
      const inv = await this.fiber.getInvoice(o.paymentHash);
      if (inv.status === "Paid") {
        if (!this.outstanding.delete(o.paymentHash)) return;
        this.store.invoicePaid(o.paymentHash);
        this.ledger.markPaid(o.seq);
        this.emit("paid", { seq: o.seq, paymentHash: o.paymentHash, msSinceIssued: Date.now() - o.issuedAt });
        void this.topUp();
      } else if (inv.status === "Open" && this.ledger.paused && Date.now() - o.issuedAt > (this.opts.staleDueMs ?? DEFAULT_STALE_DUE_MS) && this.isOldestOutstanding(o)) {
        this.log.info({ seq: o.seq }, "due invoice still unpaid; cancelling and re-issuing");
        await this.fiber.cancelInvoice(o.paymentHash).catch(() => undefined);
        o.issuedAt = Date.now(); // re-checked next poll; Cancelled status then re-invoices
      } else if (inv.status === "Expired" || inv.status === "Cancelled") {
        this.outstanding.delete(o.paymentHash);
        this.store.invoiceExpired(o.paymentHash);
        this.ledger.markExpired(o.seq);
        this.log.info({ seq: o.seq, status: inv.status }, "invoice lapsed unpaid; re-invoicing");
        void this.topUp();
      }
    } catch (err) {
      this.log.debug({ err: (err as Error).message, seq: o.seq }, "invoice check failed");
    } finally {
      o.checking = false;
    }
  }

  private isOldestOutstanding(o: Outstanding): boolean {
    for (const other of this.outstanding.values()) if (other.seq < o.seq) return false;
    return true;
  }

  /** Stops polling. Open invoices stay valid until they expire; a late payment still lands in our channel. */
  stop() {
    this.stopped = true;
    clearInterval(this.timer);
  }
}
