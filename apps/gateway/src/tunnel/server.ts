// Accepts sharer agents on GET /tunnel (WebSocket upgrade), authenticates their hello,
// and keeps a registry of live SharerSessions the proxy can route buyer streams through.
import type http from "node:http";
import { EventEmitter } from "node:events";
import { WebSocketServer, type WebSocket, type RawData } from "ws";
import { PROTOCOL_VERSION, encodeMessage, parseAgentMessage, type Capability, type Category, type PaymentTerms } from "@perbyte/protocol";
import type { Repo } from "../repo.ts";
import { newId } from "../repo.ts";
import type { Logger } from "../log.ts";
import { SharerSession } from "./session.ts";

const HELLO_TIMEOUT_MS = 10_000;
const HEARTBEAT_MS = 15_000;
const MAX_FRAME = 1024 * 1024;

export interface TunnelEvents {
  session: [SharerSession];
}

export class TunnelServer extends EventEmitter<TunnelEvents> {
  private readonly wss = new WebSocketServer({ noServer: true, maxPayload: MAX_FRAME });
  private readonly sessions = new Map<string, SharerSession>();
  private readonly byPubkey = new Map<string, SharerSession>();
  private readonly heartbeat: NodeJS.Timeout;
  /** Reliability score (0–100) per sharer pubkey, for routing; unset means every sharer ties. */
  scoreOf: ((pubkey: string) => number) | null = null;

  constructor(private readonly repo: Repo, private readonly terms: PaymentTerms, private readonly log: Logger, private readonly opts: { trustProxy?: boolean } = {}) {
    super();
    this.heartbeat = setInterval(() => { for (const s of this.sessions.values()) s.heartbeat(); }, HEARTBEAT_MS);
    this.heartbeat.unref();
  }

  /** Hooks the WebSocket upgrade for `path` on an existing HTTP server. */
  attach(server: http.Server, path = "/tunnel") {
    server.on("upgrade", (req, socket, head) => {
      if (new URL(req.url ?? "/", "http://x").pathname !== path) return;
      // Behind a reverse proxy (Caddy in production) the socket address is the proxy's; the sharer's
      // real address is the last hop the proxy appended to X-Forwarded-For.
      const forwarded = this.opts.trustProxy ? String(req.headers["x-forwarded-for"] ?? "").split(",").map((s) => s.trim()).filter(Boolean).pop() : undefined;
      const remote = (forwarded ?? req.socket.remoteAddress ?? "?").replace(/^::ffff:/, "");
      this.wss.handleUpgrade(req, socket, head, (ws) => this.onConnection(ws, remote));
    });
  }

  list(): SharerSession[] {
    return [...this.sessions.values()];
  }

  get(id: string) {
    return this.sessions.get(id);
  }

  /**
   * Picks a sharer for a buyer stream: right country (if requested), not paused, accepting the
   * category, not in `exclude` (sharers that already failed this request). Among those: not busy
   * first, then the best reliability score less a penalty per active stream (spreads the load).
   */
  pick(category: Category, country?: string, capability: Capability = "connect", exclude?: ReadonlySet<string>): SharerSession | null {
    let best: SharerSession | null = null;
    let bestRank = -Infinity;
    for (const s of this.sessions.values()) {
      if (country && s.country !== country) continue;
      if (exclude?.has(s.pubkey)) continue;
      if (!s.can(capability)) continue;
      if (!s.accepts(category)) continue;
      const rank = (this.scoreOf?.(s.pubkey) ?? 0) - 15 * s.activeStreams;
      if (!best || (best.busy && !s.busy) || (best.busy === s.busy && rank > bestRank)) { best = s; bestRank = rank; }
    }
    return best;
  }

  private onConnection(ws: WebSocket, remote: string) {
    const helloTimer = setTimeout(() => ws.close(4001, "hello timeout"), HELLO_TIMEOUT_MS);
    let session: SharerSession | null = null;

    ws.on("message", (data: RawData, isBinary: boolean) => {
      const buf = Array.isArray(data) ? Buffer.concat(data) : Buffer.from(data as ArrayBuffer);
      if (!session) {
        if (isBinary) return ws.close(4002, "expected hello");
        clearTimeout(helloTimer);
        session = this.handshake(ws, buf.toString("utf8"), remote);
        return;
      }
      if (isBinary) return session.onBinary(buf);
      const parsed = parseAgentMessage(buf.toString("utf8"));
      if (!parsed.ok) return session.terminate(`bad message: ${parsed.error.slice(0, 80)}`);
      const m = parsed.value;
      switch (m.type) {
        case "opened": return session.onOpened(m.streamId);
        case "fetch_head": return session.onFetchHead(m.streamId, { status: m.status, finalUrl: m.finalUrl, contentType: m.contentType, headers: m.headers });
        case "open_failed": return session.onOpenFailed(m.streamId, m.reason);
        case "close": return session.onRemoteClose(m.streamId, m.reason);
        case "state": return session.onState(m.paused, m.reason, m.settings);
        case "invoice": {
          let amount: bigint;
          try { amount = BigInt(m.amount); } catch { return session.terminate("bad invoice amount"); }
          session.emit("invoice", { seq: m.seq, invoice: m.invoice, paymentHash: m.paymentHash, amount });
          return;
        }
        case "hello": return session.terminate("duplicate hello");
      }
    });
    ws.on("pong", () => session?.markAlive());
    ws.on("close", (code, reason) => {
      clearTimeout(helloTimer);
      session?.onSocketClosed(`socket closed (${code}${reason.length ? " " + reason.toString() : ""})`);
    });
    ws.on("error", (err) => this.log.warn({ err: err.message, remote }, "tunnel socket error"));
  }

  private handshake(ws: WebSocket, text: string, remote: string): SharerSession | null {
    const parsed = parseAgentMessage(text);
    const reject = (reason: string) => {
      this.log.info({ remote, reason }, "rejected sharer hello");
      ws.send(encodeMessage({ type: "reject", reason }));
      ws.close(4003, reason.slice(0, 120));
      return null;
    };
    if (!parsed.ok) return reject(`invalid hello: ${parsed.error.slice(0, 120)}`);
    const hello = parsed.value;
    if (hello.type !== "hello") return reject("expected hello");
    const pubkey = hello.fiberPubkey.replace(/^0x/, "").toLowerCase();
    const sharer = this.repo.authenticateSharer(pubkey, hello.token);
    if (!sharer) return reject("unknown sharer or bad token");

    // One live session per sharer: a reconnect replaces the old one.
    this.byPubkey.get(pubkey)?.terminate("replaced by a new connection");

    const id = newId("ses");
    const session = new SharerSession(id, pubkey, hello.country, hello.settings, this.terms, ws, this.log.child({ session: id }), {
      capabilities: hello.capabilities,
      client: hello.client,
      remoteIp: remote,
      wallet: hello.wallet,
    });
    this.repo.startSession(id, pubkey, hello.country);
    this.repo.touchSharer(pubkey);
    this.sessions.set(id, session);
    this.byPubkey.set(pubkey, session);
    session.on("closed", (reason) => {
      this.sessions.delete(id);
      if (this.byPubkey.get(pubkey) === session) this.byPubkey.delete(pubkey);
      this.repo.endSession(id, reason, { bytes: session.observedBytes, ticksPaid: session.guard.ticksPaid, earned: session.earned },
        Date.now(), { client: session.info.client, network: session.exit?.org ?? null, country: session.country });
      this.repo.touchSharer(pubkey);
      this.log.info({ session: id, reason, bytes: session.observedBytes }, "sharer session ended");
    });
    session.send({ type: "welcome", protocol: PROTOCOL_VERSION, sessionId: id, terms: this.terms });
    this.log.info({ session: id, sharer: pubkey.slice(0, 12), country: hello.country, agent: hello.agentVersion, client: hello.client, capabilities: hello.capabilities }, "sharer connected");
    this.emit("session", session);
    return session;
  }

  close() {
    clearInterval(this.heartbeat);
    for (const s of this.sessions.values()) s.terminate("gateway shutting down");
    this.wss.close();
  }
}
