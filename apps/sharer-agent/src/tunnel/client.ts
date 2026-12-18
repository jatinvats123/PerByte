// Keeps the sharer connected to the gateway: dials out (works behind home NAT), sends hello,
// starts an AgentSession on welcome, and reconnects with capped exponential backoff.
import WebSocket from "ws";
import { FiberClient } from "@perbyte/fiber";
import { PROTOCOL_VERSION, encodeMessage, parseGatewayMessage, type LockScript, type SharingSettings } from "@perbyte/protocol";
import { AGENT_VERSION, type AgentConfig } from "../config.ts";
import type { AgentStore } from "../store.ts";
import type { Logger } from "../log.ts";
import { AgentSession, publicDialer, publicFetcher, type Dialer } from "./session.ts";
import type { Fetcher } from "../relay.ts";

export type ConnectionState = "idle" | "connecting" | "connected" | "rejected" | "backoff";

export interface TunnelIdentity {
  fiberPubkey: string;
  token: string;
  /** The Fiber node's funding lock (from node_info); its rulebook cell lives under it. */
  lock?: LockScript;
}

export class TunnelClient {
  state: ConnectionState = "idle";
  lastError: string | null = null;
  session: AgentSession | null = null;
  private ws: WebSocket | null = null;
  private attempt = 0;
  private retryTimer: NodeJS.Timeout | null = null;
  private stopped = false;
  private readonly listeners = new Set<() => void>();

  constructor(
    private readonly config: AgentConfig,
    private readonly identity: TunnelIdentity,
    private readonly fiber: FiberClient,
    private readonly store: AgentStore,
    private readonly settings: () => SharingSettings,
    private readonly log: Logger,
    private readonly dial: Dialer = publicDialer,
    private readonly fetcher: Fetcher = publicFetcher,
  ) {}

  /** Subscribe to any state change (used to push live updates to the UI). */
  onChange(fn: () => void): () => void {
    this.listeners.add(fn);
    return () => this.listeners.delete(fn);
  }

  private changed() {
    for (const fn of this.listeners) fn();
  }

  start() {
    this.stopped = false;
    this.connect();
  }

  private connect() {
    if (this.stopped) return;
    this.state = "connecting";
    this.changed();
    const ws = new WebSocket(this.config.tunnelUrl, { maxPayload: 1024 * 1024, handshakeTimeout: 10_000 });
    this.ws = ws;

    ws.on("open", () => {
      ws.send(encodeMessage({
        type: "hello",
        protocol: PROTOCOL_VERSION,
        agentVersion: AGENT_VERSION,
        fiberPubkey: this.identity.fiberPubkey,
        country: this.config.country,
        settings: this.settings(),
        token: this.identity.token,
        capabilities: ["connect", "fetch"],
        client: "agent",
        // The node's own funding lock: where the gateway looks for this sharer's rulebook cell.
        ...(this.identity.lock ? { wallet: { lock: this.identity.lock } } : {}),
      }));
    });

    ws.on("message", (data, isBinary) => {
      const buf = Array.isArray(data) ? Buffer.concat(data) : Buffer.from(data as ArrayBuffer);
      if (isBinary) return this.session?.onBinary(buf);
      const parsed = parseGatewayMessage(buf.toString("utf8"));
      if (!parsed.ok) {
        this.log.warn({ error: parsed.error }, "bad message from gateway");
        return;
      }
      const m = parsed.value;
      switch (m.type) {
        case "welcome":
          this.attempt = 0;
          this.state = "connected";
          this.lastError = null;
          this.session = new AgentSession(m.sessionId, m.terms, ws, this.fiber, this.store, this.settings, { expirySeconds: this.config.invoiceExpirySeconds, staleDueMs: this.config.staleInvoiceMs },
            this.log.child({ session: m.sessionId }), () => this.changed(), this.dial, this.fetcher);
          this.log.info({ session: m.sessionId, tickBytes: m.terms.tickBytes, pricePerTick: m.terms.pricePerTick }, "connected to gateway");
          this.changed();
          return;
        case "reject":
          this.state = "rejected";
          this.lastError = m.reason;
          this.log.error({ reason: m.reason }, "gateway rejected this agent");
          this.changed();
          return;
        case "open":
          void this.session?.onOpen(m.streamId, m.host, m.port, m.category, m.buyerRef);
          return;
        case "fetch":
          void this.session?.onFetch(m.streamId, m.url, m.category, m.buyerRef, m.maxBytes, m.resume);
          return;
        case "liquidity":
          this.log.info({ state: m.state, detail: m.detail }, "payment channel");
          return;
        case "close":
          this.session?.onClose(m.streamId);
          return;
        case "paid":
          this.session?.onPaidHint(m.paymentHash);
          return;
      }
    });

    ws.on("close", (code, reason) => {
      this.session?.close("gateway connection lost");
      this.session = null;
      this.ws = null;
      if (this.stopped) { this.state = "idle"; this.changed(); return; }
      if (this.state === "rejected" || code === 4003) {
        // Bad token or unknown sharer: retrying with the same credentials would not help.
        this.state = "rejected";
        this.lastError ??= reason.toString() || "rejected";
        this.changed();
        return;
      }
      this.scheduleRetry(`closed (${code}${reason.length ? " " + reason.toString() : ""})`);
    });

    ws.on("error", (err) => {
      this.lastError = err.message;
      this.log.debug({ err: err.message }, "tunnel socket error");
    });
  }

  private scheduleRetry(why: string) {
    const delay = Math.min(30_000, 500 * 2 ** this.attempt) * (0.75 + Math.random() * 0.5);
    this.attempt += 1;
    this.state = "backoff";
    this.lastError = why;
    this.log.info({ why, retryInMs: Math.round(delay) }, "gateway disconnected; will retry");
    this.changed();
    this.retryTimer = setTimeout(() => this.connect(), delay);
  }

  /** Called after settings change so the gateway learns them and rules re-apply. */
  settingsChanged() {
    this.session?.settingsChanged();
    this.changed();
  }

  stop() {
    this.stopped = true;
    if (this.retryTimer) clearTimeout(this.retryTimer);
    this.session?.close("agent stopping");
    this.ws?.close(1000, "agent stopping");
  }
}
