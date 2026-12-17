// Tick accounting. Pure state machines, no I/O, so both sides and the tests share them.
//
// Bytes are metered in fixed ticks (default 1 MiB). Tick k covers bytes ((k-1)·T, k·T].
//
// Sharer side (SharerLedger):
//   • serves at most allowance = (ticksPaid + creditTicks) · T bytes, then pauses;
//   • keeps `lookahead` invoices outstanding ahead of usage, so a gateway that pays
//     promptly never hits the allowance and traffic never stalls;
//   • if paused for longer than cutoffMs, cuts every stream (max loss: creditTicks).
//
// Gateway side (PayGuard):
//   • meters the same payload bytes independently;
//   • pays invoice `seq` only if seq ≤ ticksStarted(observedBytes) + prepayTicks,
//     so a dishonest agent cannot bill for traffic that never flowed.

export interface LedgerTerms {
  tickBytes: number;
  creditTicks: number;
  cutoffMs: number;
}

export type InvoiceState = "issued" | "paid" | "expired";

export interface LedgerSnapshot {
  bytesServed: number;
  ticksIssued: number;
  ticksPaid: number;
  allowanceBytes: number;
  overAllowance: boolean;
  pausedSince: number | null;
  unpaidTicks: number;
}

/** Number of ticks touched by `bytes` (0 bytes → 0 ticks, 1 byte → 1 tick). */
export const ticksStarted = (bytes: number, tickBytes: number) => Math.ceil(bytes / tickBytes);

export class SharerLedger {
  readonly terms: LedgerTerms;
  readonly lookahead: number;
  private bytes = 0;
  private issued = 0;
  private readonly invoices = new Map<number, InvoiceState>();
  private paidCount = 0;
  private pausedAt: number | null = null;

  constructor(terms: LedgerTerms, opts: { lookahead?: number } = {}) {
    if (terms.tickBytes <= 0) throw new RangeError("tickBytes must be > 0");
    this.terms = terms;
    this.lookahead = opts.lookahead ?? Math.max(1, terms.creditTicks);
  }

  get bytesServed() { return this.bytes; }
  get ticksIssued() { return this.issued; }
  get ticksPaid() { return this.paidCount; }
  get allowanceBytes() { return (this.paidCount + this.terms.creditTicks) * this.terms.tickBytes; }

  /** Bytes that may still flow before the allowance is reached (0 when over). */
  get headroomBytes() { return Math.max(0, this.allowanceBytes - this.bytes); }

  /** Records relayed payload bytes. Returns true if this pushed the sharer over its allowance. */
  record(n: number, now = Date.now()): boolean {
    if (!Number.isInteger(n) || n < 0) throw new RangeError(`record: bad byte count ${n}`);
    const wasOver = this.bytes >= this.allowanceBytes;
    this.bytes += n;
    const over = this.bytes >= this.allowanceBytes;
    if (over && this.pausedAt === null) this.pausedAt = now;
    return over && !wasOver;
  }

  /**
   * How many new invoices should be issued now to stay `lookahead` ticks ahead.
   * Expired invoices don't count, so their ticks are automatically re-invoiced.
   */
  invoicesNeeded(): number {
    const target = ticksStarted(this.bytes, this.terms.tickBytes) + this.lookahead;
    return Math.max(0, target - (this.issued - this.expiredCount));
  }

  /** Reserves the next tick sequence number for an invoice about to be created. */
  nextSeq(): number {
    this.issued += 1;
    this.invoices.set(this.issued, "issued");
    return this.issued;
  }

  /** Marks tick `seq` paid. Returns true if this lifted a pause. Idempotent. */
  markPaid(seq: number): boolean {
    const st = this.invoices.get(seq);
    if (st === undefined) throw new RangeError(`markPaid: unknown seq ${seq}`);
    if (st === "paid") return false;
    this.invoices.set(seq, "paid");
    this.paidCount += 1;
    if (this.pausedAt !== null && this.bytes < this.allowanceBytes) {
      this.pausedAt = null;
      return true;
    }
    return false;
  }

  /**
   * An invoice that expired or was cancelled unpaid. Sequence numbers are never reused:
   * invoicesNeeded() asks for a replacement, which gets a fresh seq.
   */
  markExpired(seq: number): void {
    if (this.invoices.get(seq) !== "issued") return;
    this.invoices.set(seq, "expired");
    this.expiredCount += 1;
  }

  private expiredCount = 0;

  /** True once paused past the cutoff: the caller must cut all streams. */
  shouldCut(now = Date.now()): boolean {
    return this.pausedAt !== null && now - this.pausedAt >= this.terms.cutoffMs;
  }

  get paused() { return this.pausedAt !== null; }

  outstanding(): number[] {
    return [...this.invoices].filter(([, s]) => s === "issued").map(([seq]) => seq);
  }

  snapshot(): LedgerSnapshot {
    return {
      bytesServed: this.bytes,
      ticksIssued: this.issued,
      ticksPaid: this.paidCount,
      allowanceBytes: this.allowanceBytes,
      overAllowance: this.bytes >= this.allowanceBytes,
      pausedSince: this.pausedAt,
      unpaidTicks: this.outstanding().length,
    };
  }
}

export class PayGuard {
  readonly tickBytes: number;
  readonly prepayTicks: number;
  private observed = 0;
  /** Seqs paid or with a payment in flight. Counted against the allowance. */
  private readonly committed = new Set<number>();

  constructor(opts: { tickBytes: number; prepayTicks: number }) {
    this.tickBytes = opts.tickBytes;
    this.prepayTicks = opts.prepayTicks;
  }

  get observedBytes() { return this.observed; }
  get ticksPaid() { return this.committed.size; }

  observe(n: number): void {
    if (!Number.isInteger(n) || n < 0) throw new RangeError(`observe: bad byte count ${n}`);
    this.observed += n;
  }

  /**
   * How many ticks the gateway will pay in total given the bytes it has seen.
   * Count-based, not seq-based: when an invoice expires the agent re-invoices under a new seq,
   * so seq numbers can run ahead of ticks without the sharer asking for more money.
   */
  maxPayableTicks(): number {
    return ticksStarted(this.observed, this.tickBytes) + this.prepayTicks;
  }

  /** Decide whether to pay invoice `seq`. Returns a reason string when refusing. */
  check(seq: number): { pay: true } | { pay: false; reason: string; retry: boolean } {
    if (!Number.isInteger(seq) || seq < 1) return { pay: false, reason: `invalid seq ${seq}`, retry: false };
    if (this.committed.has(seq)) return { pay: false, reason: `seq ${seq} already paid`, retry: false };
    const max = this.maxPayableTicks();
    if (this.committed.size >= max) {
      return { pay: false, reason: `${this.committed.size} ticks already paid for ${this.observed} observed bytes (max ${max})`, retry: true };
    }
    return { pay: true };
  }

  /** Commit to paying `seq` (call before sending, so concurrent invoices cannot overshoot). */
  recordPaid(seq: number): void {
    this.committed.add(seq);
  }

  /** The payment for `seq` failed: free its slot so a replacement invoice can be paid. */
  release(seq: number): void {
    this.committed.delete(seq);
  }
}
