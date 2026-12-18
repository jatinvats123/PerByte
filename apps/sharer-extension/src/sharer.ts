// The browser sharer: connects to the gateway's tunnel, runs fetch jobs from this browser's own
// connection, meters every byte and bills it per tick with invoices from the in-extension Fiber
// node. Same rules as the desktop agent:
//   - no bytes beyond paid ticks + credit; if payment stops, every job is cut,
//   - a tick counts as paid only when OUR node reports the invoice Paid,
//   - the sharer's switch, hours and daily cap always win.
import {
  PROTOCOL_VERSION,
  SharerLedger,
  checkFetchUrl,
  chunk,
  encodeData,
  encodeMessage,
  parseGatewayMessage,
  type AgentMessage,
  type Category,
  type PauseReason,
  type PaymentTerms,
  type SharingSettings,
} from "@perbyte/protocol";
import { FiberHost, toHex } from "./fiber-host.ts";
import type { Store } from "./store.ts";
import { VERSION, type Job, type Status } from "./shared.ts";

const POLL_MS = 150;
const STALE_DUE_MS = 15_000;
const WS_HIGH = 4 * 1024 * 1024;
const KEPT_HEADERS = ["content-language", "cache-control", "last-modified", "etag", "server", "vary", "x-cache", "cf-ray", "age", "accept-ranges", "content-range", "content-length", "content-encoding"];

const sleep = (ms: number) => new Promise((r) => setTimeout(r, ms));
const localHour = (tz: string) => Number(new Intl.DateTimeFormat("en-US", { hour: "numeric", hourCycle: "h23", timeZone: tz }).format(new Date()));

/** Null when a host resolves only to public addresses, else why it is refused (see dns.ts). */
export type HostCheck = (host: string) => Promise<string | null>;

interface Running {
  id: number;
  job: Job;
  abort: AbortController;
  headSent: boolean;
}

interface Outstanding { seq: number; paymentHash: string; issuedAt: number; checking: boolean }

class Session {
  readonly ledger: SharerLedger;
  private readonly outstanding = new Map<string, Outstanding>();
  private readonly running = new Map<number, Running>();
  private readonly timer: ReturnType<typeof setInterval>;
  private issuing = false;
  private closed = false;
  reason: PauseReason | null = null;
  lastPaymentMs: number | null = null;
  earned = 0n;

  constructor(
    readonly id: string,
    readonly terms: PaymentTerms,
    private readonly ws: WebSocket,
    private readonly node: FiberHost,
    private readonly store: Store,
    private readonly hostCheck: HostCheck,
    private readonly log: (s: string) => void,
    private readonly changed: () => void,
  ) {
    this.ledger = new SharerLedger({ tickBytes: terms.tickBytes, creditTicks: terms.creditTicks, cutoffMs: terms.cutoffMs }, { lookahead: terms.prepayTicks });
    this.timer = setInterval(() => { void this.poll(); this.evaluate(); }, POLL_MS);
    void this.topUp();
    this.evaluate(true);
  }

  private send(m: AgentMessage) {
    if (!this.closed && this.ws.readyState === WebSocket.OPEN) this.ws.send(encodeMessage(m));
  }

  settings(): SharingSettings {
    const s = this.store.settings;
    return { dailyCapBytes: s.dailyCapMiB * 1024 * 1024, allowedHours: s.allowedHours, timezone: s.timezone, blockedCategories: s.blockedCategories, maxStreams: s.maxStreams };
  }

  // ── rules ────────────────────────────────────────────────────────────────
  private currentReason(): PauseReason | null {
    const s = this.store.settings;
    if (!s.enabled) return "user";
    if (s.allowedHours.length > 0 && !s.allowedHours.includes(localHour(s.timezone))) return "outside_hours";
    if (s.dailyCapMiB > 0 && this.store.todayBytes() >= s.dailyCapMiB * 1024 * 1024) return "daily_cap";
    if (this.ledger.paused) return "unpaid";
    return null;
  }

  evaluate(force = false) {
    if (this.closed) return;
    const next = this.currentReason();
    if (next === "unpaid" && this.ledger.shouldCut()) this.cutAll("payment did not arrive in time");
    if (next !== this.reason || force) {
      const prev = this.reason;
      this.reason = next;
      if (next && next !== "unpaid") this.cutAll(`sharing paused: ${next}`);
      this.send({ type: "state", paused: next !== null, reason: next, bytesServed: this.ledger.bytesServed, ticksPaid: this.ledger.ticksPaid, settings: this.settings() });
      if (prev !== next && (prev || next)) this.log(next ? `paused (${next})` : "sharing");
      this.changed();
    }
  }

  private meter(n: number) {
    this.ledger.record(n);
    this.store.addBytes(n);
    if (this.ledger.invoicesNeeded() > 0) void this.topUp();
    if (this.ledger.paused && this.reason === null) this.evaluate();
  }

  // ── billing (one invoice per tick, from our own node) ────────────────────
  async topUp() {
    if (this.issuing || this.closed) return;
    this.issuing = true;
    try {
      while (!this.closed && this.ledger.invoicesNeeded() > 0) {
        const seq = this.ledger.nextSeq();
        const amount = BigInt(this.terms.pricePerTick);
        const res = await this.node.newInvoice({
          amount: toHex(amount),
          currency: this.terms.currency,
          description: `PerByte bandwidth tick ${seq} (${this.terms.tickBytes} bytes), session ${this.id}`,
          expiry: toHex(3600),
          hash_algorithm: "sha256",
        });
        const paymentHash = res.invoice.data.payment_hash;
        this.outstanding.set(paymentHash, { seq, paymentHash, issuedAt: Date.now(), checking: false });
        this.send({ type: "invoice", seq, invoice: res.invoice_address, paymentHash, amount: amount.toString() });
      }
    } catch (err) {
      this.log(`could not create an invoice: ${(err as Error).message ?? err}`);
    } finally {
      this.issuing = false;
    }
  }

  hint(paymentHash: string) {
    const o = this.outstanding.get(paymentHash);
    if (o) void this.check(o);
  }

  private async poll() {
    if (this.closed) return;
    await Promise.all([...this.outstanding.values()].map((o) => this.check(o)));
  }

  private async check(o: Outstanding) {
    if (o.checking || this.closed) return;
    o.checking = true;
    try {
      const inv = await this.node.getInvoice(o.paymentHash);
      if (inv.status === "Paid") {
        if (!this.outstanding.delete(o.paymentHash)) return;
        this.ledger.markPaid(o.seq);
        this.lastPaymentMs = Date.now() - o.issuedAt;
        this.earned += BigInt(this.terms.pricePerTick);
        this.store.addEarned(BigInt(this.terms.pricePerTick));
        this.evaluate();
        this.changed();
        void this.topUp();
      } else if (inv.status === "Open" && this.ledger.paused && Date.now() - o.issuedAt > STALE_DUE_MS && this.oldest(o)) {
        await this.node.cancelInvoice(o.paymentHash).catch(() => undefined);
        o.issuedAt = Date.now();
      } else if (inv.status === "Expired" || inv.status === "Cancelled") {
        this.outstanding.delete(o.paymentHash);
        this.ledger.markExpired(o.seq);
        void this.topUp();
      }
    } catch {
      // node busy; next poll retries
    } finally {
      o.checking = false;
    }
  }

  private oldest(o: Outstanding) {
    for (const other of this.outstanding.values()) if (other.seq < o.seq) return false;
    return true;
  }

  // ── fetch jobs ───────────────────────────────────────────────────────────
  async onFetch(streamId: number, url: string, category: Category, maxBytes: number, resume?: { from: number; ifRange: string }) {
    const s = this.store.settings;
    const refuse = (reason: string, job?: Job) => {
      this.send({ type: "open_failed", streamId, reason: reason.slice(0, 200) });
      if (job) { job.outcome = `refused: ${reason}`; this.changed(); }
    };
    if (this.reason && (this.reason !== "unpaid" || this.ledger.shouldCut())) return refuse(`paused: ${this.reason}`);
    if (s.blockedCategories.includes(category)) return refuse(`category ${category} blocked by sharer`);
    if (this.running.size >= s.maxStreams) return refuse("too many jobs");
    const checked = checkFetchUrl(url);
    if (!checked.ok) return refuse(checked.reason);

    const job: Job = { id: streamId, host: checked.host, category, startedAt: Date.now(), bytes: 0, outcome: null };
    // Never fetch something on the sharer's own network (router, NAS, LAN): check where the name points first.
    const lan = await this.hostCheck(checked.host);
    if (lan) { this.store.pushJob(job); return refuse(lan, job); }
    this.store.pushJob(job);
    const abort = new AbortController();
    const run: Running = { id: streamId, job, abort, headSent: false };
    this.running.set(streamId, run);
    const headTimer = setTimeout(() => abort.abort("no response in 20 s"), 20_000);
    try {
      // credentials: "omit" — the sharer's own cookies and logins never go into a buyer's request.
      // resume: another sharer dropped mid-download; fetch only the rest, if the page is unchanged.
      const res = await fetch(checked.url, {
        credentials: "omit", redirect: "follow", cache: "no-store", referrerPolicy: "no-referrer", signal: abort.signal,
        headers: resume ? { Range: `bytes=${resume.from}-`, "If-Range": resume.ifRange } : undefined,
      });
      clearTimeout(headTimer);
      const final = checkFetchUrl(res.url || checked.url.toString());
      if (!final.ok) { abort.abort(); this.running.delete(streamId); return refuse(`redirected to a refused URL: ${final.reason}`, job); }
      // Redirects can land somewhere else: check the final host the same way before relaying a byte.
      if (final.host !== checked.host) {
        const finalLan = await this.hostCheck(final.host);
        if (finalLan) { abort.abort(); this.running.delete(streamId); return refuse(finalLan, job); }
      }
      if (!this.running.has(streamId)) return;

      const headers: Record<string, string> = {};
      for (const h of KEPT_HEADERS) { const v = res.headers.get(h); if (v) headers[h] = v.slice(0, 512); }
      run.headSent = true;
      this.send({ type: "fetch_head", streamId, status: res.status, finalUrl: final.url.toString(), contentType: (res.headers.get("content-type") ?? "application/octet-stream").slice(0, 200), headers });
      this.changed();

      const reader = res.body?.getReader();
      let outcome = "fetched";
      if (reader) {
        for (;;) {
          const { done, value } = await reader.read();
          if (done || !this.running.has(streamId)) break;
          let buf = value;
          const room = maxBytes - job.bytes;
          if (buf.length >= room) { buf = buf.subarray(0, Math.max(0, room)); outcome = "size limit reached"; }
          for (const part of chunk(buf)) {
            // Hold while waiting for a tick payment; give up if it never comes.
            while (this.reason === "unpaid" && !this.ledger.shouldCut() && this.running.has(streamId)) await sleep(20);
            if (this.reason || !this.running.has(streamId)) { outcome = this.reason ? `cut: ${this.reason}` : "cancelled"; break; }
            while (this.ws.bufferedAmount > WS_HIGH && this.running.has(streamId)) await sleep(10);
            this.ws.send(encodeData(streamId, part));
            job.bytes += part.length;
            this.meter(part.length);
          }
          if (outcome !== "fetched") { void reader.cancel().catch(() => {}); break; }
        }
      }
      this.finish(streamId, outcome, true);
    } catch (err) {
      clearTimeout(headTimer);
      const msg = (err as Error)?.message ?? String(err);
      if (this.running.has(streamId) && !run.headSent) {
        this.running.delete(streamId);
        refuse(`fetch failed: ${msg}`, job);
      } else {
        this.finish(streamId, `fetch error: ${msg}`, true);
      }
    }
  }

  onClose(streamId: number) {
    this.finish(streamId, "buyer closed", false);
  }

  private finish(streamId: number, outcome: string, notify: boolean) {
    const r = this.running.get(streamId);
    if (!r) return;
    this.running.delete(streamId);
    r.abort.abort();
    r.job.outcome = outcome;
    if (notify) this.send({ type: "close", streamId, reason: outcome.slice(0, 200) });
    this.changed();
  }

  private cutAll(reason: string) {
    for (const id of [...this.running.keys()]) this.finish(id, reason, true);
  }

  close() {
    if (this.closed) return;
    for (const id of [...this.running.keys()]) this.finish(id, "gateway connection lost", false);
    this.closed = true;
    clearInterval(this.timer);
  }
}

/** Keeps a tunnel to the gateway up, reconnecting with backoff, and exposes status for the popup. */
export class BrowserSharer {
  phase: Status["phase"] = "connecting";
  detail: string | null = null;
  session: Session | null = null;
  liquidity: Status["liquidity"] = { state: null, detail: null, sponsorTx: null, fundingTx: null };
  private ws: WebSocket | null = null;
  private attempt = 0;
  private retry: ReturnType<typeof setTimeout> | null = null;
  private stopped = true;

  constructor(
    private readonly node: FiberHost,
    private readonly store: Store,
    private readonly hostCheck: HostCheck,
    private readonly log: (s: string) => void,
    private readonly changed: () => void,
  ) {}

  start() {
    if (!this.stopped) return;
    this.stopped = false;
    void this.connect();
  }

  stop() {
    this.stopped = true;
    if (this.retry) clearTimeout(this.retry);
    this.session?.close();
    this.session = null;
    this.ws?.close(1000, "sharer stopped");
    this.ws = null;
    this.phase = "off";
    this.changed();
  }

  settingsChanged() {
    this.session?.evaluate(true);
  }

  private async register(): Promise<string | null> {
    const s = this.store.settings;
    const known = this.store.token(s.gatewayUrl, this.node.pubkey);
    if (known) return known;
    this.phase = "registering";
    this.changed();
    const res = await fetch(new URL("/api/sharers/register", s.gatewayUrl), {
      method: "POST",
      headers: { "Content-Type": "application/json" },
      body: JSON.stringify({ fiberPubkey: this.node.pubkey, country: s.country }),
    });
    if (!res.ok) throw new Error(`registration failed (HTTP ${res.status})`);
    const j = (await res.json()) as { token: string };
    this.store.setToken(s.gatewayUrl, this.node.pubkey, j.token);
    return j.token;
  }

  private async connect() {
    if (this.stopped) return;
    let token: string | null;
    try {
      token = await this.register();
    } catch (err) {
      return this.backoff((err as Error).message);
    }
    if (!token || this.stopped) return;
    this.phase = "connecting";
    this.changed();
    const s = this.store.settings;
    const url = new URL("/tunnel", s.gatewayUrl);
    url.protocol = url.protocol === "https:" ? "wss:" : "ws:";
    const ws = new WebSocket(url);
    ws.binaryType = "arraybuffer";
    this.ws = ws;
    ws.onopen = () => {
      ws.send(encodeMessage({
        type: "hello",
        protocol: PROTOCOL_VERSION,
        agentVersion: `perbyte-extension/${VERSION}`,
        fiberPubkey: this.node.pubkey,
        country: s.country,
        settings: { dailyCapBytes: s.dailyCapMiB * 1024 * 1024, allowedHours: s.allowedHours, timezone: s.timezone, blockedCategories: s.blockedCategories, maxStreams: s.maxStreams },
        token: token!,
        capabilities: ["fetch"],
        client: "browser",
        ...(this.node.lock ? { wallet: { lock: this.node.lock } } : {}),
      }));
    };
    ws.onmessage = (ev) => {
      if (typeof ev.data !== "string") return; // the gateway sends no body bytes for fetch jobs
      const parsed = parseGatewayMessage(ev.data);
      if (!parsed.ok) return;
      const m = parsed.value;
      switch (m.type) {
        case "welcome":
          this.attempt = 0;
          this.phase = "connected";
          this.detail = null;
          this.session = new Session(m.sessionId, m.terms, ws, this.node, this.store, this.hostCheck, this.log, this.changed);
          this.log("connected to the PerByte gateway");
          this.changed();
          return;
        case "reject":
          this.phase = "rejected";
          this.detail = m.reason;
          if (/token|unknown sharer/i.test(m.reason)) this.store.setToken(s.gatewayUrl, this.node.pubkey, null);
          this.log(`gateway refused: ${m.reason}`);
          this.changed();
          return;
        case "liquidity":
          this.liquidity = { state: m.state, detail: m.detail ?? null, sponsorTx: m.sponsorTx ?? this.liquidity.sponsorTx, fundingTx: m.fundingTx ?? this.liquidity.fundingTx };
          this.log(`payment channel: ${m.state}${m.detail ? ` (${m.detail})` : ""}`);
          this.changed();
          return;
        case "fetch":
          void this.session?.onFetch(m.streamId, m.url, m.category, m.maxBytes, m.resume);
          return;
        case "open":
          ws.send(encodeMessage({ type: "open_failed", streamId: m.streamId, reason: "browser sharers only run fetch jobs" }));
          return;
        case "close":
          this.session?.onClose(m.streamId);
          return;
        case "paid":
          this.session?.hint(m.paymentHash);
          return;
      }
    };
    ws.onclose = (ev) => {
      this.session?.close();
      this.session = null;
      this.ws = null;
      if (this.stopped) return;
      if (this.phase === "rejected" && ev.code === 4003) {
        // Token no longer valid: register again from scratch on the next try.
        this.store.setToken(s.gatewayUrl, this.node.pubkey, null);
      }
      this.backoff(`gateway connection closed (${ev.code})`);
    };
  }

  private backoff(why: string) {
    if (this.stopped) return;
    const delay = Math.min(30_000, 1000 * 2 ** this.attempt) * (0.75 + Math.random() * 0.5);
    this.attempt += 1;
    this.phase = "backoff";
    this.detail = why;
    this.changed();
    this.retry = setTimeout(() => void this.connect(), delay);
  }
}
