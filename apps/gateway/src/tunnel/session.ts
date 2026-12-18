// One connected sharer agent. Multiplexes buyer streams over a single WebSocket and
// meters every payload byte independently of the agent (PayGuard), which is what the
// gateway trusts when deciding which of the agent's invoices to pay.
import type { HopHint } from "@perbyte/fiber";
import type { Rulebook } from "@perbyte/protocol";
import { Duplex } from "node:stream";
import { EventEmitter } from "node:events";
import type WebSocket from "ws";
import {
  PayGuard,
  chunk,
  decodeData,
  encodeData,
  encodeMessage,
  type Capability,
  type Category,
  type GatewayMessage,
  type LiquidityState,
  type LockScript,
  type PaymentTerms,
  type PauseReason,
  type SharingSettings,
} from "@perbyte/protocol";
import type { Logger } from "../log.ts";

/** Above this many buffered bytes on the socket, stream writers wait for the drain. */
const WS_HIGH_WATER = 4 * 1024 * 1024;
const OPEN_TIMEOUT_MS = 15_000;

export interface SessionEvents {
  invoice: [{ seq: number; invoice: string; paymentHash: string; amount: bigint }];
  state: [{ paused: boolean; reason: PauseReason | null }];
  closed: [reason: string];
}

export interface FetchRequest {
  url: string;
  category: Category;
  buyerRef: string;
  maxBytes: number;
  /** Failover: fetch only bytes from `from` on, if unchanged since the first sharer's response. */
  resume?: { from: number; ifRange: string };
}

export interface FetchHeadInfo {
  status: number;
  finalUrl: string;
  contentType: string;
  headers: Record<string, string>;
}

/** Where this sharer's traffic really exits, as the gateway sees it (not what the sharer claims). */
export interface ExitInfo {
  ip: string;
  country: string | null;
  org: string | null;
  city: string | null;
  verified: boolean;
}

export interface ActiveRulebook {
  /** "0x<tx hash>:<index>" of the cell. */
  outPoint: string;
  rules: Rulebook;
}

export interface SessionInfo {
  capabilities: Capability[];
  client: "agent" | "browser";
  remoteIp: string;
  wallet?: { lock: LockScript };
}

export interface OpenStreamRequest {
  host: string;
  port: number;
  category: Category;
  buyerRef: string;
}

export class TunnelStream extends Duplex {
  bytesUp = 0;   // buyer → destination
  bytesDown = 0; // destination → buyer
  closeReason = "";

  constructor(readonly id: number, private readonly session: SharerSession) {
    super({ allowHalfOpen: false });
  }

  override _write(chunkBuf: Buffer, _enc: BufferEncoding, cb: (err?: Error | null) => void) {
    this.bytesUp += chunkBuf.length;
    this.session.sendData(this.id, chunkBuf, cb);
  }

  /** Tunnel streams are not half-closable: ending the write side closes the stream. */
  override _final(cb: (err?: Error | null) => void) {
    cb();
    this.destroy();
  }

  override _read() {
    // Remote-side backpressure is bounded by the sharer's payment allowance; see docs/protocol.
  }

  override _destroy(err: Error | null, cb: (err: Error | null) => void) {
    this.session.closeStream(this.id, this.closeReason || (err ? err.message : "buyer closed"));
    cb(err);
  }

  /** Data arriving from the destination via the agent. */
  deliver(payload: Buffer) {
    this.bytesDown += payload.length;
    this.push(payload);
  }
}

export class SharerSession extends EventEmitter<SessionEvents> {
  readonly guard: PayGuard;
  readonly startedAt = Date.now();
  paused = false;
  pauseReason: PauseReason | null = null;
  pausedAt: number | null = null;
  earned = 0n;
  private nextStreamId = 1;
  private readonly streams = new Map<number, TunnelStream>();
  private readonly pendingOpens = new Map<number, { resolve: (s: TunnelStream) => void; reject: (e: Error) => void; timer: NodeJS.Timeout }>();
  private readonly fetchHeads = new Map<number, FetchHeadInfo>();
  /** Verified exit (filled in shortly after connect by the gateway's IP lookup). */
  exit: ExitInfo | null = null;
  /**
   * State of the hub's payment channel to this sharer. Only "ready" sharers get buyer traffic:
   * routing to a sharer the gateway cannot pay would just make it cut the stream.
   */
  liquidity: LiquidityState = "ready";
  /** Route hints for paying this sharer (its last hop is a private channel from the hub). */
  hopHints: HopHint[] = [];
  /** The sharer's on-chain rulebook (rulebooks.ts), when it has published one for this node. */
  rulebook: ActiveRulebook | null = null;
  /** Why the on-chain rulebook refuses a stream for `category` now, or null; set with `rulebook`. */
  rulebookCheck: ((category: Category) => string | null) | null = null;
  private alive = true;
  closed = false;
  private readonly parked: { streamId: number; buf: Buffer; cb: (err?: Error | null) => void }[] = [];
  private parkTimer: NodeJS.Timeout | null = null;

  constructor(
    readonly id: string,
    readonly pubkey: string,
    readonly declaredCountry: string,
    public settings: SharingSettings,
    readonly terms: PaymentTerms,
    private readonly ws: WebSocket,
    private readonly log: Logger,
    readonly info: SessionInfo = { capabilities: ["connect"], client: "agent", remoteIp: "?" },
  ) {
    super();
    // Prepay exactly as far ahead as the agent's ledger invoices.
    this.guard = new PayGuard({ tickBytes: terms.tickBytes, prepayTicks: terms.prepayTicks });
  }

  get activeStreams() { return this.streams.size; }

  /** Country used for routing: the verified exit country when known, else what the sharer declared. */
  get country(): string {
    return this.exit?.country ?? this.declaredCountry;
  }

  can(cap: Capability): boolean {
    return this.info.capabilities.includes(cap);
  }

  setLiquidity(state: LiquidityState, extra: { detail?: string; sponsorTx?: string; fundingTx?: string } = {}) {
    this.liquidity = state;
    this.send({ type: "liquidity", state, ...extra });
  }
  get observedBytes() { return this.guard.observedBytes; }

  /**
   * True if this sharer can take a new stream for `category` right now. A sharer briefly waiting
   * for a tick payment ("unpaid", within the cut-off) still accepts: the stream just waits a moment.
   */
  accepts(category: Category): boolean {
    if (this.closed || this.liquidity !== "ready" || this.streams.size >= this.settings.maxStreams || this.settings.blockedCategories.includes(category)) return false;
    if (this.rulebookCheck?.(category)) return false;
    if (!this.paused) return true;
    return this.pauseReason === "unpaid" && this.pausedAt !== null && Date.now() - this.pausedAt < this.terms.cutoffMs;
  }

  /** For routing: sharers not waiting on a payment come first. */
  get busy(): boolean {
    return this.paused;
  }

  send(msg: GatewayMessage) {
    if (this.closed) return;
    this.ws.send(encodeMessage(msg));
  }

  /** Asks the agent to connect to host:port; resolves with a Duplex once the agent confirms. */
  openStream(req: OpenStreamRequest): Promise<TunnelStream> {
    if (!this.accepts(req.category)) return Promise.reject(new Error("sharer cannot accept streams right now"));
    const id = this.nextStreamId++;
    const stream = new TunnelStream(id, this);
    return new Promise((resolve, reject) => {
      const timer = setTimeout(() => {
        this.pendingOpens.delete(id);
        reject(new Error(`sharer did not open ${req.host}:${req.port} within ${OPEN_TIMEOUT_MS} ms`));
      }, OPEN_TIMEOUT_MS);
      this.pendingOpens.set(id, {
        resolve: (s) => { clearTimeout(timer); resolve(s); },
        reject: (e) => { clearTimeout(timer); reject(e); },
        timer,
      });
      this.streams.set(id, stream);
      this.send({ type: "open", streamId: id, host: req.host, port: req.port, category: req.category, buyerRef: req.buyerRef });
    });
  }

  /**
   * Asks the sharer to fetch one URL itself. Resolves once the response head arrives; the body
   * then streams into the returned TunnelStream (metered like any other stream).
   */
  fetch(req: FetchRequest): Promise<{ stream: TunnelStream; head: FetchHeadInfo }> {
    if (!this.can("fetch")) return Promise.reject(new Error("this sharer does not do fetch jobs"));
    if (!this.accepts(req.category)) return Promise.reject(new Error("sharer cannot accept streams right now"));
    const id = this.nextStreamId++;
    const stream = new TunnelStream(id, this);
    return new Promise((resolve, reject) => {
      const timer = setTimeout(() => {
        this.pendingOpens.delete(id);
        this.streams.delete(id);
        this.send({ type: "close", streamId: id, reason: "fetch timed out" });
        reject(new Error(`sharer did not answer the fetch within ${OPEN_TIMEOUT_MS * 2} ms`));
      }, OPEN_TIMEOUT_MS * 2);
      this.pendingOpens.set(id, {
        resolve: (s) => { clearTimeout(timer); resolve({ stream: s, head: this.fetchHeads.get(id)! }); this.fetchHeads.delete(id); },
        reject: (e) => { clearTimeout(timer); reject(e); },
        timer,
      });
      this.streams.set(id, stream);
      this.send({ type: "fetch", streamId: id, url: req.url, category: req.category, buyerRef: req.buyerRef, maxBytes: req.maxBytes, ...(req.resume ? { resume: req.resume } : {}) });
    });
  }

  onFetchHead(streamId: number, head: FetchHeadInfo) {
    if (!this.pendingOpens.has(streamId)) return;
    this.fetchHeads.set(streamId, head);
    this.onOpened(streamId);
  }

  /**
   * Bytes the gateway lets flow before more ticks are paid: (ticks paid or in flight + credit).
   * Mirrors the agent's own allowance so buyer uploads wait at the gateway (TCP backpressure to
   * the buyer) instead of piling up in the sharer's memory while a payment settles.
   */
  get allowanceBytes() {
    return (this.guard.ticksPaid + Math.max(1, this.terms.creditTicks)) * this.terms.tickBytes;
  }

  private canSend() {
    return !this.closed && !this.paused && this.guard.observedBytes < this.allowanceBytes;
  }

  sendData(streamId: number, buf: Buffer, cb: (err?: Error | null) => void) {
    if (this.closed) return cb(new Error("tunnel closed"));
    if (this.parked.length > 0 || !this.canSend()) {
      this.parked.push({ streamId, buf, cb });
      this.parkTimer ??= setInterval(() => this.flushParked(), 10);
      return;
    }
    this.transmit(streamId, buf, cb);
  }

  /** Sends parked writes, in order, as allowance frees up. */
  flushParked() {
    while (this.parked.length > 0 && this.canSend()) {
      const p = this.parked.shift()!;
      if (!this.streams.has(p.streamId)) { p.cb(new Error("stream closed")); continue; }
      this.transmit(p.streamId, p.buf, p.cb);
    }
    if (this.parked.length === 0 && this.parkTimer) {
      clearInterval(this.parkTimer);
      this.parkTimer = null;
    }
  }

  private transmit(streamId: number, buf: Buffer, cb: (err?: Error | null) => void) {
    this.guard.observe(buf.length);
    const parts = [...chunk(buf)];
    let pending = parts.length;
    let failed = false;
    const done = (err?: Error) => {
      if (failed) return;
      if (err) { failed = true; return cb(err); }
      if (--pending === 0) {
        if (this.ws.bufferedAmount > WS_HIGH_WATER) this.waitDrain(() => cb());
        else cb();
      }
    };
    for (const p of parts) this.ws.send(encodeData(streamId, p), { binary: true }, done);
  }

  private waitDrain(cb: () => void) {
    const check = () => (this.closed || this.ws.bufferedAmount <= WS_HIGH_WATER / 2 ? cb() : setTimeout(check, 10));
    check();
  }

  closeStream(streamId: number, reason: string) {
    if (!this.streams.delete(streamId)) return;
    this.send({ type: "close", streamId, reason: reason.slice(0, 200) });
  }

  // ── inbound from the agent ────────────────────────────────────────────────
  onBinary(frame: Buffer) {
    const d = decodeData(frame);
    if (!d) return this.terminate("malformed data frame");
    const stream = this.streams.get(d.streamId);
    if (!stream) return; // late data for a closed stream
    this.guard.observe(d.payload.length);
    stream.deliver(Buffer.from(d.payload.buffer, d.payload.byteOffset, d.payload.byteLength));
  }

  onOpened(streamId: number) {
    const p = this.pendingOpens.get(streamId);
    const s = this.streams.get(streamId);
    if (!p || !s) return;
    this.pendingOpens.delete(streamId);
    p.resolve(s);
  }

  onOpenFailed(streamId: number, reason: string) {
    const p = this.pendingOpens.get(streamId);
    this.pendingOpens.delete(streamId);
    this.streams.delete(streamId);
    p?.reject(new Error(`sharer refused: ${reason}`));
  }

  onRemoteClose(streamId: number, reason?: string) {
    const s = this.streams.get(streamId);
    if (!s) return;
    this.streams.delete(streamId);
    s.closeReason = reason ?? "destination closed";
    s.push(null);
    // A fetch job can deliver its head, whole body and close in one burst, before the reader has
    // attached. Destroying now would drop those buffered bytes, so end the stream once they are read.
    if (s.readableLength === 0 && s.readableFlowing) {
      s.destroy();
      return;
    }
    const timer = setTimeout(() => s.destroy(), 30_000);
    timer.unref();
    s.once("end", () => { clearTimeout(timer); s.destroy(); });
  }

  onState(paused: boolean, reason: PauseReason | null, settings?: SharingSettings) {
    if (!paused) this.pausedAt = null;
    else if (!this.paused || reason !== this.pauseReason) this.pausedAt = Date.now();
    this.paused = paused;
    this.pauseReason = reason;
    if (settings) this.settings = settings;
    if (!paused) this.flushParked();
    this.emit("state", { paused, reason });
  }

  markAlive() { this.alive = true; }

  /** Heartbeat tick: returns false (and terminates) if the last ping went unanswered. */
  heartbeat(): boolean {
    if (!this.alive) { this.terminate("heartbeat timeout"); return false; }
    this.alive = false;
    this.ws.ping();
    return true;
  }

  terminate(reason: string) {
    if (this.closed) return;
    this.log.warn({ session: this.id, reason }, "terminating sharer session");
    this.ws.close(4000, reason.slice(0, 120));
    this.onSocketClosed(reason);
  }

  /** Called once when the socket goes away, for any reason. */
  onSocketClosed(reason: string) {
    if (this.closed) return;
    this.closed = true;
    if (this.parkTimer) clearInterval(this.parkTimer);
    for (const p of this.parked.splice(0)) p.cb(new Error("tunnel closed"));
    for (const [, p] of this.pendingOpens) p.reject(new Error("tunnel closed"));
    this.pendingOpens.clear();
    for (const s of this.streams.values()) { s.closeReason = "sharer disconnected"; s.destroy(); }
    this.streams.clear();
    this.emit("closed", reason);
  }
}
