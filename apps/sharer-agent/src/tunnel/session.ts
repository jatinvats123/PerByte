// One tunnel session with the gateway, from the sharer's side: relays buyer streams,
// meters bytes, enforces the sharer's rules (on/off, hours, daily cap) and the payment rule
// (no service beyond paid ticks + credit; cut everything if payment stops).
import type net from "node:net";
import type { Readable } from "node:stream";
import type WebSocket from "ws";
import { FiberClient } from "@perbyte/fiber";
import {
  SharerLedger,
  chunk,
  decodeData,
  encodeData,
  encodeMessage,
  type AgentMessage,
  type Category,
  type PauseReason,
  type PaymentTerms,
  type SharingSettings,
} from "@perbyte/protocol";
import { BillingDesk, type BillingOptions } from "../billing.ts";
import { RelayRefused, connectTcp, resolvePublic, makePublicFetcher, type Fetcher } from "../relay.ts";

/** Opens the outbound connection for a stream. Default: resolve, refuse private addresses, connect. */
export type Dialer = (host: string, port: number) => Promise<net.Socket>;
export const publicDialer: Dialer = async (host, port) => connectTcp(await resolvePublic(host), port);
export const publicFetcher: Fetcher = makePublicFetcher();
import { localDay, localHour, type AgentStore } from "../store.ts";
import type { Logger } from "../log.ts";

/**
 * Gateway→destination bytes the agent will hold (all streams together) while paused for payment.
 * An honest gateway stops sending at its own allowance, which can run at most about one tick
 * ahead of ours (a payment it committed that we have not seen settle yet), plus in-flight frames.
 */
const queueLimit = (terms: PaymentTerms) => (terms.prepayTicks + Math.max(1, terms.creditTicks) + 1) * terms.tickBytes + 512 * 1024;
const RULES_INTERVAL_MS = 1_000;

interface Relay {
  id: number;
  socket: net.Socket | null;
  /** Fetch jobs: the response body being streamed back (no bytes go the other way). */
  body: Readable | null;
  limit: number;
  activityId: number;
  bytes: number;
  queued: Buffer[];
  queuedBytes: number;
  host: string;
}

const source = (r: Relay): { pause(): unknown; resume(): unknown } | null => r.socket ?? r.body;

export interface SessionStats {
  sessionId: string;
  connectedAt: number;
  terms: PaymentTerms;
  paused: boolean;
  pauseReason: PauseReason | null;
  activeStreams: number;
  bytesServed: number;
  ticksIssued: number;
  ticksPaid: number;
  allowanceBytes: number;
  lastPaymentMs: number | null;
}

export class AgentSession {
  readonly ledger: SharerLedger;
  readonly billing: BillingDesk;
  readonly connectedAt = Date.now();
  private readonly relays = new Map<number, Relay>();
  private reason: PauseReason | null = null;
  private readonly rulesTimer: NodeJS.Timeout;
  private closed = false;
  private queuedTotal = 0;
  lastPaymentMs: number | null = null;

  constructor(
    readonly sessionId: string,
    readonly terms: PaymentTerms,
    private readonly ws: WebSocket,
    private readonly fiber: FiberClient,
    private readonly store: AgentStore,
    private settings: () => SharingSettings,
    billingOpts: BillingOptions,
    private readonly log: Logger,
    private readonly onChange: () => void,
    private readonly dial: Dialer = publicDialer,
    private readonly fetcher: Fetcher = publicFetcher,
  ) {
    this.ledger = new SharerLedger({ tickBytes: terms.tickBytes, creditTicks: terms.creditTicks, cutoffMs: terms.cutoffMs }, { lookahead: terms.prepayTicks });
    this.billing = new BillingDesk(fiber, this.ledger, terms, sessionId, store, billingOpts, log);
    this.billing.on("invoice", (i) => this.send({ type: "invoice", seq: i.seq, invoice: i.invoice, paymentHash: i.paymentHash, amount: i.amount.toString() }));
    this.billing.on("paid", (p) => {
      this.lastPaymentMs = p.msSinceIssued;
      this.evaluate();
      this.onChange();
    });
    this.billing.on("error", (err) => this.log.error({ err: err.message }, "could not create invoice on our Fiber node"));
    this.rulesTimer = setInterval(() => this.evaluate(), RULES_INTERVAL_MS);
    void this.billing.topUp();
    this.evaluate(true);
  }

  private send(m: AgentMessage) {
    if (!this.closed && this.ws.readyState === this.ws.OPEN) this.ws.send(encodeMessage(m));
  }

  // ── rules ────────────────────────────────────────────────────────────────
  private currentReason(): PauseReason | null {
    const s = this.settings();
    if (!this.store.enabled) return "user";
    if (s.allowedHours.length > 0 && !s.allowedHours.includes(localHour(s.timezone))) return "outside_hours";
    if (s.dailyCapBytes > 0 && this.store.usage(localDay(s.timezone)) >= s.dailyCapBytes) return "daily_cap";
    if (this.ledger.paused) return "unpaid";
    return null;
  }

  /** Re-evaluates pause state; pushes a state message and applies it when it changes. */
  evaluate(force = false) {
    if (this.closed) return;
    const next = this.currentReason();
    if (next === "unpaid" && this.ledger.shouldCut()) {
      this.cutAll("payment did not arrive in time");
    }
    if (next !== this.reason || force) {
      const prev = this.reason;
      this.reason = next;
      if (next && next !== "unpaid") this.cutAll(`sharing paused: ${next}`);
      for (const r of this.relays.values()) {
        if (next) source(r)?.pause();
        else { source(r)?.resume(); this.flushQueue(r); }
      }
      this.send({ type: "state", paused: next !== null, reason: next, bytesServed: this.ledger.bytesServed, ticksPaid: this.ledger.ticksPaid, settings: this.settings() });
      if (prev !== next) this.log.info({ from: prev, to: next }, next ? "paused" : "resumed");
      this.onChange();
    }
  }

  /** Settings changed in the UI: tell the gateway and re-check rules. */
  settingsChanged() {
    this.evaluate(true);
  }

  private meter(n: number) {
    this.ledger.record(n);
    this.store.addUsage(localDay(this.settings().timezone), n);
    if (this.ledger.invoicesNeeded() > 0) void this.billing.topUp();
    if (this.ledger.paused && this.reason === null) this.evaluate();
  }

  // ── streams ──────────────────────────────────────────────────────────────
  async onOpen(streamId: number, host: string, port: number, category: Category, buyerRef: string) {
    const s = this.settings();
    const refuse = (reason: string) => this.send({ type: "open_failed", streamId, reason });
    // Waiting briefly for a tick payment is fine (the stream starts when it lands); anything else refuses.
    if (this.reason && (this.reason !== "unpaid" || this.ledger.shouldCut())) return refuse(`paused: ${this.reason}`);
    if (s.blockedCategories.includes(category)) return refuse(`category ${category} blocked by sharer`);
    if (this.relays.size >= s.maxStreams) return refuse("too many streams");

    const activityId = this.store.logOpen({ sessionId: this.sessionId, streamId, host, port, category, buyerRef });
    const relay: Relay = { id: streamId, socket: null, body: null, limit: Infinity, activityId, bytes: 0, queued: [], queuedBytes: 0, host };
    this.relays.set(streamId, relay);
    try {
      const socket = await this.dial(host, port);
      if (!this.relays.has(streamId) || this.closed) { socket.destroy(); return; }
      relay.socket = socket;
      // Opened while waiting for a payment: hold the destination until the pause lifts.
      if (this.reason) socket.pause();
      socket.on("data", (buf: Buffer) => this.fromDestination(relay, buf));
      socket.on("close", () => this.finish(relay, "destination closed", true));
      socket.on("error", () => this.finish(relay, "destination error", true));
      this.send({ type: "opened", streamId });
      this.flushQueue(relay);
      this.onChange();
    } catch (err) {
      const reason = err instanceof RelayRefused ? err.message : "connect failed";
      this.relays.delete(streamId);
      this.store.logClose(activityId, 0, `refused: ${reason}`);
      refuse(reason);
    }
  }

  /** A fetch job: the agent makes the HTTPS request itself and streams the response back. */
  async onFetch(streamId: number, url: string, category: Category, buyerRef: string, maxBytes: number, resume?: { from: number; ifRange: string }) {
    const s = this.settings();
    const refuse = (reason: string) => this.send({ type: "open_failed", streamId, reason });
    if (this.reason && (this.reason !== "unpaid" || this.ledger.shouldCut())) return refuse(`paused: ${this.reason}`);
    if (s.blockedCategories.includes(category)) return refuse(`category ${category} blocked by sharer`);
    if (this.relays.size >= s.maxStreams) return refuse("too many streams");
    let host = "?";
    try { host = new URL(url).hostname; } catch { return refuse("bad url"); }
    const activityId = this.store.logOpen({ sessionId: this.sessionId, streamId, host, port: 443, category, buyerRef });
    const relay: Relay = { id: streamId, socket: null, body: null, limit: maxBytes, activityId, bytes: 0, queued: [], queuedBytes: 0, host };
    this.relays.set(streamId, relay);
    try {
      const res = await this.fetcher(url, resume ? { range: resume } : undefined);
      if (!this.relays.has(streamId) || this.closed) { res.body.destroy(); return; }
      relay.body = res.body;
      if (this.reason) res.body.pause();
      this.send({ type: "fetch_head", streamId, status: res.status, finalUrl: res.finalUrl, contentType: res.contentType, headers: res.headers });
      res.body.on("data", (buf: Buffer) => {
        const room = relay.limit - relay.bytes;
        if (buf.length >= room) {
          if (room > 0) this.fromDestination(relay, buf.subarray(0, room));
          this.finish(relay, "size limit reached", true);
          return;
        }
        this.fromDestination(relay, buf);
      });
      res.body.on("end", () => this.finish(relay, "fetched", true));
      res.body.on("error", () => this.finish(relay, "fetch error", true));
      this.onChange();
    } catch (err) {
      const reason = err instanceof RelayRefused ? err.message : "fetch failed";
      this.relays.delete(streamId);
      this.store.logClose(activityId, 0, `refused: ${reason}`);
      refuse(reason);
    }
  }

  private fromDestination(relay: Relay, buf: Buffer) {
    for (const part of chunk(buf)) {
      this.ws.send(encodeData(relay.id, part), { binary: true });
    }
    relay.bytes += buf.length;
    this.meter(buf.length);
    if (this.ws.bufferedAmount > 4 * 1024 * 1024) {
      source(relay)?.pause();
      const resume = () => (this.ws.bufferedAmount < 1024 * 1024 || this.closed ? (this.reason ? null : source(relay)?.resume()) : setTimeout(resume, 10));
      setTimeout(resume, 10);
    }
  }

  onBinary(frame: Buffer) {
    const d = decodeData(frame);
    if (!d) return;
    const relay = this.relays.get(d.streamId);
    if (!relay) return;
    if (relay.body || relay.limit !== Infinity) return; // fetch jobs carry no upload
    const payload = Buffer.from(d.payload.buffer, d.payload.byteOffset, d.payload.byteLength);
    if (this.reason || !relay.socket) {
      relay.queued.push(payload);
      relay.queuedBytes += payload.length;
      this.queuedTotal += payload.length;
      if (this.queuedTotal > queueLimit(this.terms)) this.finish(relay, "gateway sent past the paid allowance", true);
      return;
    }
    this.toDestination(relay, payload);
  }

  private toDestination(relay: Relay, payload: Buffer) {
    relay.socket!.write(payload);
    relay.bytes += payload.length;
    this.meter(payload.length);
  }

  private flushQueue(relay: Relay) {
    if (!relay.socket || this.reason) return;
    const q = relay.queued;
    this.queuedTotal -= relay.queuedBytes;
    relay.queued = [];
    relay.queuedBytes = 0;
    for (const p of q) this.toDestination(relay, p);
  }

  onClose(streamId: number) {
    const relay = this.relays.get(streamId);
    if (relay) this.finish(relay, "buyer closed", false);
  }

  private finish(relay: Relay, outcome: string, notifyGateway: boolean) {
    if (!this.relays.delete(relay.id)) return;
    this.queuedTotal -= relay.queuedBytes;
    relay.queued = [];
    relay.queuedBytes = 0;
    relay.socket?.destroy();
    relay.body?.destroy();
    this.store.logClose(relay.activityId, relay.bytes, outcome);
    if (notifyGateway) this.send({ type: "close", streamId: relay.id, reason: outcome });
    this.onChange();
  }

  private cutAll(reason: string) {
    if (this.relays.size === 0) return;
    this.log.warn({ streams: this.relays.size, reason }, "cutting all streams");
    for (const r of [...this.relays.values()]) this.finish(r, reason, true);
  }

  onPaidHint(paymentHash: string) {
    this.billing.hint(paymentHash);
  }

  stats(): SessionStats {
    return {
      sessionId: this.sessionId,
      connectedAt: this.connectedAt,
      terms: this.terms,
      paused: this.reason !== null,
      pauseReason: this.reason,
      activeStreams: this.relays.size,
      bytesServed: this.ledger.bytesServed,
      ticksIssued: this.ledger.ticksIssued,
      ticksPaid: this.ledger.ticksPaid,
      allowanceBytes: this.ledger.allowanceBytes,
      lastPaymentMs: this.lastPaymentMs,
    };
  }

  close(reason: string) {
    if (this.closed) return;
    for (const r of [...this.relays.values()]) this.finish(r, reason, false);
    this.closed = true;
    clearInterval(this.rulesTimer);
    this.billing.stop();
  }
}
