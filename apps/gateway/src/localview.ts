// LocalView: "show me this page as people in <country> see it".
//
// A buyer (or a visitor to the free sandbox) gives a URL and a country. The gateway picks a home
// sharer whose verified exit is in that country, the sharer fetches the page from its own
// connection, and the bytes come back through the metered tunnel, so the sharer is paid per MiB
// over Fiber exactly as for proxy traffic. The answer carries the page, where it really came from
// (country and network of the exit, checked by the gateway), timing, size, cost, and the Fiber
// payments that settled while it loaded.
import crypto from "node:crypto";
import { MIB, checkDestination, checkFetchUrl, costForBytes, matchesPattern, type Category } from "@perbyte/protocol";
import type { Repo, BuyerRow } from "./repo.ts";
import type { TunnelServer } from "./tunnel/server.ts";
import type { FetchHeadInfo, SharerSession } from "./tunnel/session.ts";
import type { BuyerMeter } from "./metering.ts";
import { maskIp, networkName } from "./exit.ts";
import type { Logger } from "./log.ts";

export interface LocalViewOptions {
  maxBytes: number;
  buyerPricePerMiB: bigint;
  sharerPricePerMiB: bigint;
  sandboxFetchesPerDay: number;
  sandboxBytesPerDay: number;
  /** Hosts the free sandbox may fetch (buyers use their own approved allowlist). */
  sandboxHosts: string[];
  /** How long to wait for payments of the last ticks to settle before answering. */
  settleWaitMs: number;
}

/** Public pages that show local prices, languages or content: good for a first look. */
export const DEFAULT_SANDBOX_HOSTS = [
  "*.wikipedia.org", "www.bbc.com", "www.booking.com", "www.amazon.com", "www.amazon.in", "www.amazon.co.uk", "www.amazon.de",
  "www.ebay.com", "www.apple.com", "www.netflix.com", "store.steampowered.com", "www.ikea.com", "www.mcdonalds.com",
  "www.airbnb.com", "www.google.com", "www.youtube.com", "www.spotify.com", "www.aliexpress.com", "www.nike.com", "www.uniqlo.com",
  "ipinfo.io", "www.cloudflare.com", "example.com", "www.example.com",
];

export class LocalViewError extends Error {
  constructor(readonly code: string, message: string, readonly status: 400 | 402 | 403 | 404 | 429 | 502 | 503 = 400) {
    super(message);
  }
}

export interface LocalViewReceipt {
  paymentHash: string;
  preimage: string | null;
  amount: string;
  fee: string | null;
  latencyMs: number | null;
  settledAt: number | null;
}

export interface LocalViewShowcase {
  id: string;
  recordedAt: number;
  country: string;
  url: string;
  finalUrl: string;
  status: number;
  contentType: string;
  preview: { path: string; rawPath: string } | null;
  bytes: number;
  timing: { firstByteMs: number; totalMs: number };
  exit: { country: string | null; network: string | null; city: string | null; ip: string; verified: boolean; client: "agent" | "browser" };
  sharer: string;
  facts: { title: string | null; lang: string | null; prices: string[]; currency: string | null };
  legs: LocalViewLeg[];
  receipts: LocalViewReceipt[];
}

export interface LocalViewResult {
  id: string;
  url: string;
  finalUrl: string;
  country: string;
  status: number;
  contentType: string;
  headers: Record<string, string>;
  /** Where the fetched page can be viewed (sandboxed: no scripts, served with its own CSP). */
  preview: { path: string; rawPath: string } | null;
  truncated: boolean;
  bytes: number;
  timing: { firstByteMs: number; totalMs: number };
  exit: { country: string | null; network: string | null; city: string | null; ip: string; verified: boolean; client: "agent" | "browser" };
  sharer: string;
  facts: { title: string | null; lang: string | null; prices: string[]; currency: string | null };
  billing: { mode: "sandbox" | "buyer" | "wallet"; costShannons: string; sharerEarnedShannons: string; pricePerMiB: string };
  payments: { paymentHash: string; preimage: string | null; amount: string; fee: string | null; latencyMs: number | null }[];
  /** False when every sharer dropped before the end (the body is what arrived). */
  complete: boolean;
  /** One entry per sharer that worked on this fetch; more than one means a failover happened. */
  legs: LocalViewLeg[];
}

export interface LocalViewLeg {
  sharer: string;
  country: string;
  network: string | null;
  client: "agent" | "browser";
  bytes: number;
  /** Byte offset this sharer resumed from (null: from the start). */
  resumedFrom: number | null;
  outcome: string;
}

const MAX_LEGS = 3;
export const MAX_SHOWCASE_HTML_BYTES = MIB;
const MAX_SHOWCASE_PER_COUNTRY = 3;
const FINISHED = new Set(["fetched", "size limit reached", "destination closed", "LocalView timeout"]);
const FETCH_DEADLINE_MS = 45_000;
const short = (k: string) => k.slice(0, 10) + "…" + k.slice(-6);

const CURRENCIES: [RegExp, string][] = [
  [/₹|\bINR\b|Rs\.?\s?\d/, "INR"], [/£|\bGBP\b/, "GBP"], [/€|\bEUR\b/, "EUR"], [/¥|\bJPY\b|\bCNY\b/, "JPY/CNY"], [/₦|\bNGN\b/, "NGN"],
  [/R\$|\bBRL\b/, "BRL"], [/₩|\bKRW\b/, "KRW"], [/\bA\$|\bAUD\b/, "AUD"], [/\bC\$|\bCAD\b/, "CAD"], [/\bS\$|\bSGD\b/, "SGD"], [/\$|\bUSD\b/, "USD"],
];
const PRICE_RE = /(?:₹|£|€|¥|₦|R\$|₩|A\$|C\$|S\$|US\$|\$|Rs\.?)\s?\d[\d,.\s]{0,12}\d|\d[\d,.]{0,12}\s?(?:€|zł|kr|₽|USD|EUR|INR|GBP)/g;

/** Pulls a few comparable facts out of a page: title, language, prices shown, main currency. */
export function pageFacts(html: string, contentLanguage?: string): LocalViewResult["facts"] {
  const title = /<title[^>]*>([^<]{1,300})<\/title>/i.exec(html)?.[1]?.replace(/\s+/g, " ").trim() ?? null;
  const lang = /<html[^>]*\blang=["']?([A-Za-z-]{2,12})/i.exec(html)?.[1] ?? contentLanguage?.split(",")[0]?.trim() ?? null;
  const text = html.replace(/<script[\s\S]*?<\/script>|<style[\s\S]*?<\/style>/gi, " ").replace(/<[^>]+>/g, " ").replace(/&nbsp;/g, " ").replace(/\s+/g, " ");
  const prices = [...new Set((text.match(PRICE_RE) ?? []).map((p) => p.trim()))].slice(0, 8);
  let currency: string | null = null;
  const sample = prices.join(" ") || text.slice(0, 20_000);
  for (const [re, code] of CURRENCIES) if (re.test(sample)) { currency = code; break; }
  return { title: title ? decodeEntities(title) : null, lang, prices, currency: prices.length ? currency : null };
}

const decodeEntities = (s: string) => s.replace(/&amp;/g, "&").replace(/&lt;/g, "<").replace(/&gt;/g, ">").replace(/&quot;/g, '"').replace(/&#39;/g, "'");

interface Preview { at: number; html: string; finalUrl: string; contentType: string }
const PREVIEW_TTL_MS = 30 * 60_000;
const PREVIEW_MAX = 200;

export class LocalView {
  readonly sandboxBuyerId: string;
  private readonly previews = new Map<string, Preview>();

  constructor(
    private readonly repo: Repo,
    private readonly tunnels: TunnelServer,
    private readonly meter: BuyerMeter,
    private readonly log: Logger,
    private readonly opts: LocalViewOptions,
  ) {
    this.sandboxBuyerId = repo.ensureSandboxBuyer();
  }

  private keepPreview(id: string, p: Preview) {
    this.previews.set(id, p);
    const cutoff = Date.now() - PREVIEW_TTL_MS;
    for (const [k, v] of this.previews) if (v.at < cutoff || this.previews.size > PREVIEW_MAX) this.previews.delete(k);
  }

  /** Drops in-memory previews (used by tests to verify persisted showcase previews survive eviction). */
  clearPreviews() {
    this.previews.clear();
  }

  /** A stored page, ready to serve in a sandboxed frame (or as plain text with raw). */
  preview(id: string, raw: boolean): { body: string; contentType: string } | null {
    const mem = this.previews.get(id);
    const p = mem && Date.now() - mem.at <= PREVIEW_TTL_MS ? mem : this.repo.showcasePreview(id);
    if (!p) return null;
    if (raw || !/html/i.test(p.contentType)) return { body: p.html, contentType: "text/plain; charset=utf-8" };
    // Relative links and images resolve against the real page; nothing is sent as referrer.
    const base = `<meta charset="utf-8"><base href="${p.finalUrl.replace(/"/g, "&quot;")}"><meta name="referrer" content="no-referrer">`;
    const html = /<head[^>]*>/i.test(p.html) ? p.html.replace(/<head[^>]*>/i, (m) => m + base) : base + p.html;
    return { body: html, contentType: "text/html; charset=utf-8" };
  }

  /** Saved showcase fetches (newest 3 per country), without HTML, backfilling any late preimages. */
  recent(): LocalViewShowcase[] {
    const rows = this.repo.recentShowcase();
    const parsed = rows.map((row) => ({
      row,
      facts: JSON.parse(row.facts) as LocalViewResult["facts"],
      legs: JSON.parse(row.legs) as LocalViewLeg[],
      receipts: JSON.parse(row.receipts) as LocalViewReceipt[],
    }));
    const missing = [...new Set(parsed.flatMap((x) => x.receipts.filter((p) => !p.preimage).map((p) => p.paymentHash)))];
    const filled = this.repo.preimagesFor(missing);
    return parsed.map(({ row: r, facts, legs, receipts }) => {
      let updated = false;
      const nextReceipts = receipts.map((p) => {
        if (!p.preimage && filled.has(p.paymentHash)) {
          updated = true;
          return { ...p, preimage: filled.get(p.paymentHash)! };
        }
        return p;
      });
      if (updated) this.repo.updateShowcaseReceipts(r.id, JSON.stringify(nextReceipts));
      return {
        id: r.id,
        recordedAt: r.created_at,
        country: r.country,
        url: r.url,
        finalUrl: r.final_url,
        status: r.status,
        contentType: r.content_type,
        preview: r.has_html ? { path: `/api/localview/view/${r.id}`, rawPath: `/api/localview/view/${r.id}?raw=1` } : null,
        bytes: r.bytes,
        timing: { firstByteMs: r.first_byte_ms, totalMs: r.total_ms },
        exit: {
          country: r.exit_country,
          network: r.exit_network,
          city: r.exit_city,
          ip: r.exit_ip,
          verified: r.exit_verified,
          client: r.client,
        },
        sharer: r.sharer,
        facts,
        legs,
        receipts: nextReceipts,
      };
    });
  }

  /** Countries LocalView can fetch from right now, with the networks behind them. */
  countries() {
    const out = new Map<string, { country: string; sharers: number; networks: Set<string>; verified: number; browser: number }>();
    for (const s of this.tunnels.list()) {
      if (!s.can("fetch") || s.liquidity !== "ready" || s.closed) continue;
      const c = out.get(s.country) ?? { country: s.country, sharers: 0, networks: new Set<string>(), verified: 0, browser: 0 };
      c.sharers += 1;
      if (s.exit?.verified) c.verified += 1;
      if (s.info.client === "browser") c.browser += 1;
      const net = networkName(s.exit?.org ?? null);
      if (net) c.networks.add(net);
      out.set(s.country, c);
    }
    return [...out.values()].map((c) => ({ ...c, networks: [...c.networks] })).sort((a, b) => b.sharers - a.sharers);
  }

  isSandboxHost(host: string): boolean {
    return this.opts.sandboxHosts.some((p) => matchesPattern(host, p));
  }

  async fetch(req: { url: string; country: string; buyer: BuyerRow | null; visitor: string; mode?: "sandbox" | "wallet" }): Promise<LocalViewResult> {
    const checked = checkFetchUrl(req.url);
    if (!checked.ok) throw new LocalViewError("bad_url", checked.reason);
    const country = req.country.toUpperCase();
    const walletMode = req.buyer === null && req.mode === "wallet";
    const sandbox = req.buyer === null && !walletMode;
    let category: Category = "market_research";

    if (req.buyer === null) {
      if (!this.isSandboxHost(checked.host)) {
        throw new LocalViewError("host_not_in_sandbox", `Anonymous LocalView fetches a fixed list of public sites. ${checked.host} needs a verified buyer account.`, 403);
      }
      if (sandbox) {
        const used = this.repo.localViewUsage(req.visitor, Date.now() - 86_400_000);
        if (used.fetches >= this.opts.sandboxFetchesPerDay || used.bytes >= this.opts.sandboxBytesPerDay) {
          throw new LocalViewError("sandbox_limit", "Free sandbox limit reached for today. Sign up as a buyer for unlimited fetches.", 429);
        }
      }
    } else {
      const buyer = req.buyer;
      category = buyer.category as Category;
      const decision = checkDestination(checked.host, 443, { patterns: this.repo.allowlist(buyer.id), ports: [443] });
      if (!decision.allowed) throw new LocalViewError("not_allowlisted", decision.reason ?? "not on this buyer's allowlist", 403);
      const refused = this.meter.admit(buyer);
      if (refused) throw new LocalViewError("insufficient_balance", refused, 402);
    }

    const first = this.tunnels.pick(category, country, "fetch");
    if (!first) throw new LocalViewError("no_sharer", `No home connection in ${country} is sharing right now.`, 503);

    const id = `lv_${crypto.randomBytes(9).toString("base64url")}`;
    const buyerId = req.buyer?.id ?? this.sandboxBuyerId;
    const url = checked.url.toString();
    const started = Date.now();
    const deadlineAt = started + FETCH_DEADLINE_MS;

    // Failover: if the sharer drops mid-download, the next sharer in the same country fetches only
    // the rest (Range + If-Range, so the two halves are the same version of the page). A sharer
    // that ignores the range answers 200 and the fetch starts over from its body. Every sharer is
    // paid by its own session for the bytes it relayed.
    let session = first;
    let head: FetchHeadInfo | null = null;
    let validator: string | null = null;
    let chunks: Buffer[] = [];
    let size = 0;
    let complete = false;
    let firstByteMs: number | null = null;
    const legs: LocalViewLeg[] = [];
    const tried = new Set<string>();
    const legSessions: string[] = [];
    for (let candidate: SharerSession | null = first; candidate && legs.length < MAX_LEGS && Date.now() < deadlineAt;
      candidate = this.tunnels.pick(category, country, "fetch", tried)) {
      tried.add(candidate.pubkey);
      legSessions.push(candidate.id);
      session = candidate;
      const resume = size > 0 && validator ? { from: size, ifRange: validator } : undefined;
      if (size > 0 && !resume) { chunks = []; size = 0; }
      const leg: LocalViewLeg = { sharer: short(candidate.pubkey), country: candidate.exit?.country ?? candidate.country, network: networkName(candidate.exit?.org ?? null),
        client: candidate.info.client, bytes: 0, resumedFrom: resume?.from ?? null, outcome: "" };
      legs.push(leg);
      let got;
      try {
        got = await candidate.fetch({ url, category, buyerRef: buyerId.slice(-12), maxBytes: this.opts.maxBytes - (resume?.from ?? 0), resume });
      } catch (err) {
        leg.outcome = `failed: ${(err as Error).message}`.slice(0, 120);
        continue;
      }
      const { stream } = got;
      firstByteMs ??= Date.now() - started;
      if (resume) {
        const range = /^bytes (\d+)-/.exec(got.head.headers["content-range"] ?? "");
        if (got.head.status === 206 && range && Number(range[1]) === resume.from) {
          // The rest of the same body: append.
        } else if (got.head.status === 200) {
          chunks = []; size = 0; leg.resumedFrom = null; head = got.head;
        } else {
          stream.closeReason = "resume refused"; stream.destroy();
          leg.outcome = `resume refused (HTTP ${got.head.status})`;
          chunks = []; size = 0; validator = null;
          continue;
        }
      } else {
        head = got.head;
        // Byte offsets only mean the same thing to two sharers on an unencoded body: a browser cannot
        // turn off gzip, so it hands over decoded bytes. Encoded (or unlabelled-range) bodies start over.
        const encoding = (head.headers["content-encoding"] ?? "identity").toLowerCase();
        const etag = head.headers["etag"];
        validator = encoding !== "identity" ? null : etag && !etag.startsWith("W/") ? etag : head.headers["last-modified"] ?? null;
      }
      const streamRow = this.repo.openStream({ sessionId: candidate.id, buyerId, host: checked.host, port: 443, category, sharerPubkey: candidate.pubkey, rulebook: candidate.rulebook?.outPoint ?? null });
      if (req.buyer !== null) this.meter.track(buyerId, stream, streamRow);
      await new Promise<void>((resolve) => {
        const timer = setTimeout(() => { stream.closeReason = "LocalView timeout"; stream.destroy(); }, Math.max(1_000, deadlineAt - Date.now()));
        stream.on("data", (b: Buffer) => { chunks.push(b); size += b.length; leg.bytes += b.length; });
        stream.once("close", () => { clearTimeout(timer); resolve(); });
        stream.once("error", () => {});
      });
      const reason = stream.closeReason || "fetched";
      this.repo.closeStream(streamRow, stream.bytesUp, stream.bytesDown, reason);
      leg.outcome = reason;
      const expected = Number(head?.headers["content-length"] ?? NaN);
      // Only a sharer that says it finished counts as finished: a drop, an error, or a sharer that
      // cut the stream because it was not paid ("cut: unpaid") leaves the page short.
      const cutShort = !FINISHED.has(reason) || (Number.isFinite(expected) && head?.status === 200 && size < expected && reason !== "size limit reached");
      if (!cutShort || reason === "LocalView timeout") { complete = !cutShort; break; }
      this.log.info({ id, sharer: candidate.pubkey.slice(0, 12), bytes: size, reason }, "localview: sharer dropped mid-download; failing over");
    }
    const failover = legs.length > 1;
    const record = (o: { outcome: string; status?: number | null; finalUrl?: string | null; bytes?: number; ms?: number | null; cost?: bigint }) =>
      this.repo.recordLocalView({
        id, buyerId: req.buyer?.id ?? null, visitor: sandbox ? req.visitor : null, url, finalUrl: o.finalUrl ?? null, country,
        sharer: session.pubkey, exitCountry: session.exit?.country ?? null, exitOrg: session.exit?.org ?? null, status: o.status ?? null,
        bytes: o.bytes ?? 0, ms: o.ms ?? null, cost: o.cost ?? 0n, outcome: o.outcome, legs: legs.length,
      });
    if (!head || (!complete && size === 0)) {
      const why = legs.map((l) => l.outcome).filter(Boolean).pop() ?? "no sharer could fetch it";
      record({ outcome: `failed: ${why}`.slice(0, 200), ms: Date.now() - started, bytes: size });
      throw new LocalViewError("fetch_failed", failover ? `${legs.length} sharers tried; last: ${why}` : why, 502);
    }
    const totalMs = Date.now() - started;

    // Let the last tick's payment (and its preimage) land so the answer and showcase can show it.
    const deadline = Date.now() + this.opts.settleWaitMs;
    const lastLegBytes = legs[legs.length - 1]?.bytes ?? size;
    const wantPayments = Math.ceil(lastLegBytes / MIB);
    const readPayments = () =>
      failover
        ? [...new Set(legSessions)].flatMap((sid) => this.repo.payoutsSince(sid, started - 1_000))
        : this.repo.payoutsSince(session.id, started - 1_000);
    let payments = readPayments();
    while (Date.now() < deadline && (payments.length < wantPayments || payments.some((p) => !p.preimage))) {
      await new Promise((r) => setTimeout(r, 100));
      payments = readPayments();
    }

    const cost = costForBytes(size, this.opts.buyerPricePerMiB);
    const earned = costForBytes(size, this.opts.sharerPricePerMiB);
    record({ outcome: complete ? "ok" : "partial", status: head.status, finalUrl: head.finalUrl, bytes: size, ms: totalMs, cost });
    const buf = Buffer.concat(chunks);
    const isText = /^(text\/|application\/(xhtml\+xml|json|xml))/i.test(head.contentType);
    const body = isText ? buf.toString("utf8") : null;
    if (body !== null) this.keepPreview(id, { at: Date.now(), html: body, finalUrl: head.finalUrl, contentType: head.contentType });

    const exit = {
      country: session.exit?.country ?? null,
      network: networkName(session.exit?.org ?? null),
      city: session.exit?.city ?? null,
      ip: maskIp(session.exit?.ip ?? session.info.remoteIp),
      verified: session.exit?.verified ?? false,
      client: session.info.client,
    };
    const sharerShort = short(session.pubkey);
    const facts = body ? pageFacts(body, head.headers["content-language"]) : { title: null, lang: null, prices: [], currency: null };
    const receipts: LocalViewReceipt[] = payments.map((p) => ({
      paymentHash: p.payment_hash,
      preimage: p.preimage ?? null,
      amount: p.amount,
      fee: p.fee,
      latencyMs: p.latency_ms,
      settledAt: p.settled_at,
    }));

    // Privacy rule: save only complete sandbox fetches to hosts on the free sandbox list.
    // Never store or publish buyer URLs, unmasked exit IPs, or buyer identities.
    const inSandboxHosts = this.opts.sandboxHosts.some((p) => matchesPattern(checked.host, p));
    if (complete && sandbox && inSandboxHosts) {
      const html = body !== null && Buffer.byteLength(body, "utf8") <= MAX_SHOWCASE_HTML_BYTES ? body : null;
      this.repo.saveShowcase({
        id,
        createdAt: Date.now(),
        country,
        url,
        finalUrl: head.finalUrl,
        exitCountry: exit.country,
        exitNetwork: exit.network,
        exitCity: exit.city,
        exitIp: exit.ip,
        exitVerified: exit.verified,
        sharer: sharerShort,
        client: exit.client,
        status: head.status,
        bytes: size,
        firstByteMs: firstByteMs ?? totalMs,
        totalMs,
        facts: JSON.stringify(facts),
        legs: JSON.stringify(legs),
        receipts: JSON.stringify(receipts),
        contentType: head.contentType,
        html,
      }, MAX_SHOWCASE_PER_COUNTRY);
    }

    this.log.info({ id, country, host: checked.host, bytes: size, ms: totalMs, sandbox, legs: legs.length }, "localview fetch");

    return {
      id,
      url,
      finalUrl: head.finalUrl,
      country,
      status: head.status,
      contentType: head.contentType,
      headers: head.headers,
      preview: body !== null ? { path: `/api/localview/view/${id}`, rawPath: `/api/localview/view/${id}?raw=1` } : null,
      truncated: size >= this.opts.maxBytes,
      bytes: size,
      timing: { firstByteMs: firstByteMs ?? totalMs, totalMs },
      exit,
      sharer: sharerShort,
      facts,
      billing: { mode: walletMode ? "wallet" : sandbox ? "sandbox" : "buyer", costShannons: cost.toString(), sharerEarnedShannons: earned.toString(), pricePerMiB: this.opts.buyerPricePerMiB.toString() },
      payments: receipts.map((p) => ({ paymentHash: p.paymentHash, preimage: p.preimage, amount: p.amount, fee: p.fee, latencyMs: p.latencyMs })),
      complete,
      legs,
    };
  }
}
