// Charges buyers for the bytes their streams move, from their prepaid balance.
//
// Usage is flushed to the buyer ledger once a second and when a stream closes, so a buyer's
// balance is never more than ~1 s of traffic stale. When a balance runs out, that buyer's
// streams are cut and new ones are refused (HTTP 402) until they top up.
import { costForBytes } from "@perbyte/protocol";
import type { Repo, BuyerRow } from "./repo.ts";
import type { TunnelStream } from "./tunnel/session.ts";
import type { Logger } from "./log.ts";
import { transaction } from "./db/index.ts";

interface Tracked {
  buyerId: string;
  stream: TunnelStream;
  streamRowId: number;
  billedBytes: number;
}

export class BuyerMeter {
  private readonly streams = new Set<Tracked>();
  /**
   * Per buyer, the part of (bytes × price) not yet billed because it is less than one shannon
   * (kept as a numerator over 1 MiB). Keeps the total charged exactly floor(total bytes × price / MiB).
   */
  private readonly carry = new Map<string, bigint>();
  private readonly timer: NodeJS.Timeout;

  constructor(private readonly repo: Repo, private readonly pricePerMiB: bigint, private readonly log: Logger, flushMs = 1_000) {
    this.timer = setInterval(() => this.flush(), flushMs);
    this.timer.unref();
  }

  /** Minimum balance to open a stream: the price of one MiB. */
  admit(buyer: BuyerRow): string | null {
    const balance = this.repo.buyerBalance(buyer.id);
    if (balance < this.pricePerMiB) return `Insufficient balance (${balance} shannons); top up at least ${this.pricePerMiB} shannons`;
    return null;
  }

  track(buyerId: string, stream: TunnelStream, streamRowId: number) {
    const t: Tracked = { buyerId, stream, streamRowId, billedBytes: 0 };
    this.streams.add(t);
    stream.once("close", () => {
      this.bill([t]);
      this.streams.delete(t);
    });
  }

  flush() {
    if (this.streams.size === 0) return;
    this.bill([...this.streams]);
  }

  private bill(items: Tracked[]) {
    const byBuyer = new Map<string, number>();
    for (const t of items) {
      const total = t.stream.bytesUp + t.stream.bytesDown;
      const delta = total - t.billedBytes;
      if (delta <= 0) continue;
      t.billedBytes = total;
      byBuyer.set(t.buyerId, (byBuyer.get(t.buyerId) ?? 0) + delta);
    }
    if (byBuyer.size === 0) return;
    const exhausted: string[] = [];
    transaction(this.repo.db, () => {
      for (const [buyerId, delta] of byBuyer) {
        const numerator = BigInt(delta) * this.pricePerMiB + (this.carry.get(buyerId) ?? 0n);
        const cost = numerator / 1_048_576n;
        this.carry.set(buyerId, numerator % 1_048_576n);
        this.repo.addLedgerEntry(buyerId, "usage", -cost, delta);
        if (this.repo.buyerBalance(buyerId) <= 0n) exhausted.push(buyerId);
      }
    });
    for (const buyerId of exhausted) this.cutBuyer(buyerId, "balance exhausted");
  }

  private cutBuyer(buyerId: string, reason: string) {
    let n = 0;
    for (const t of this.streams) {
      if (t.buyerId !== buyerId) continue;
      t.stream.closeReason = reason;
      t.stream.destroy();
      n++;
    }
    if (n) this.log.info({ buyer: buyerId, streams: n, reason }, "cut buyer streams");
  }

  /** Exact cost of `bytes` at the buyer price (rounded up), for quotes and the dashboard. */
  quote(bytes: number): bigint {
    return costForBytes(bytes, this.pricePerMiB);
  }

  close() {
    clearInterval(this.timer);
    this.flush();
  }
}
