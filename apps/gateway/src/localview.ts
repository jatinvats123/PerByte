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
  billing: { mode: "sandbox" | "buyer"; costShannons: string; sharerEarnedShannons: string; pricePerMiB: string };
  payments: { paymentHash: string; amount: string; fee: string | null; latencyMs: number | null }[];
}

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

  /** A stored page, ready to serve in a sandboxed frame (or as plain text with raw). */
  preview(id: string, raw: boolean): { body: string; contentType: string } | null {
    const p = this.previews.get(id);
    if (!p || Date.now() - p.at > PREVIEW_TTL_MS) return null;
    if (raw || !/html/i.test(p.contentType)) return { body: p.html, contentType: "text/plain; charset=utf-8" };
    // Relative links and images resolve against the real page; nothing is sent as referrer.
    const base = `<meta charset="utf-8"><base href="${p.finalUrl.replace(/"/g, "&quot;")}"><meta name="referrer" content="no-referrer">`;
    const html = /<head[^>]*>/i.test(p.html) ? p.html.replace(/<head[^>]*>/i, (m) => m + base) : base + p.html;
    return { body: html, contentType: "text/html; charset=utf-8" };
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

  async fetch(req: { url: string; country: string; buyer: BuyerRow | null; visitor: string }): Promise<LocalViewResult> {
    const checked = checkFetchUrl(req.url);
    if (!checked.ok) throw new LocalViewError("bad_url", checked.reason);
    const country = req.country.toUpperCase();
    const sandbox = req.buyer === null;
    let category: Category = "market_research";

    if (sandbox) {
      if (!this.opts.sandboxHosts.some((p) => matchesPattern(checked.host, p))) {
        throw new LocalViewError("host_not_in_sandbox", `The free sandbox fetches a fixed list of public sites. ${checked.host} needs a verified buyer account.`, 403);
      }
      const used = this.repo.localViewUsage(req.visitor, Date.now() - 86_400_000);
      if (used.fetches >= this.opts.sandboxFetchesPerDay || used.bytes >= this.opts.sandboxBytesPerDay) {
        throw new LocalViewError("sandbox_limit", "Free sandbox limit reached for today. Sign up as a buyer for unlimited fetches.", 429);
      }
    } else {
      const buyer = req.buyer!;
      category = buyer.category as Category;
      const decision = checkDestination(checked.host, 443, { patterns: this.repo.allowlist(buyer.id), ports: [443] });
      if (!decision.allowed) throw new LocalViewError("not_allowlisted", decision.reason ?? "not on this buyer's allowlist", 403);
      const refused = this.meter.admit(buyer);
      if (refused) throw new LocalViewError("insufficient_balance", refused, 402);
    }

    const session = this.tunnels.pick(category, country, "fetch");
    if (!session) throw new LocalViewError("no_sharer", `No home connection in ${country} is sharing right now.`, 503);

    const id = `lv_${crypto.randomBytes(9).toString("base64url")}`;
    const buyerId = req.buyer?.id ?? this.sandboxBuyerId;
    const started = Date.now();
    const record = (o: { outcome: string; status?: number | null; finalUrl?: string | null; bytes?: number; ms?: number | null; cost?: bigint }) =>
      this.repo.recordLocalView({
        id, buyerId: req.buyer?.id ?? null, visitor: sandbox ? req.visitor : null, url: checked.url.toString(), finalUrl: o.finalUrl ?? null, country,
        sharer: session.pubkey, exitCountry: session.exit?.country ?? null, exitOrg: session.exit?.org ?? null, status: o.status ?? null,
        bytes: o.bytes ?? 0, ms: o.ms ?? null, cost: o.cost ?? 0n, outcome: o.outcome,
      });

    let head;
    let stream;
    try {
      ({ head, stream } = await session.fetch({ url: checked.url.toString(), category, buyerRef: buyerId.slice(-12), maxBytes: this.opts.maxBytes }));
    } catch (err) {
      record({ outcome: `failed: ${(err as Error).message}`.slice(0, 200), ms: Date.now() - started });
      throw new LocalViewError("fetch_failed", (err as Error).message, 502);
    }
    const firstByteMs = Date.now() - started;
    const streamRow = this.repo.openStream({ sessionId: session.id, buyerId, host: checked.host, port: 443, category, sharerPubkey: session.pubkey, rulebook: session.rulebook?.outPoint ?? null });
    if (!sandbox) this.meter.track(buyerId, stream, streamRow);

    const chunks: Buffer[] = [];
    let size = 0;
    await new Promise<void>((resolve) => {
      const timer = setTimeout(() => { stream.closeReason = "LocalView timeout"; stream.destroy(); }, 45_000);
      stream.on("data", (b: Buffer) => { chunks.push(b); size += b.length; });
      stream.once("close", () => { clearTimeout(timer); resolve(); });
      stream.once("error", () => {});
    });
    this.repo.closeStream(streamRow, stream.bytesUp, stream.bytesDown, stream.closeReason || "fetched");
    const totalMs = Date.now() - started;

    // Let the last tick's payment land so the answer can show it.
    const deadline = Date.now() + this.opts.settleWaitMs;
    let payments = this.repo.payoutsSince(session.id, started - 1_000);
    while (Date.now() < deadline && payments.length < Math.ceil(size / MIB)) {
      await new Promise((r) => setTimeout(r, 100));
      payments = this.repo.payoutsSince(session.id, started - 1_000);
    }

    const cost = costForBytes(size, this.opts.buyerPricePerMiB);
    const earned = costForBytes(size, this.opts.sharerPricePerMiB);
    record({ outcome: "ok", status: head.status, finalUrl: head.finalUrl, bytes: size, ms: totalMs, cost });
    const buf = Buffer.concat(chunks);
    const isText = /^(text\/|application\/(xhtml\+xml|json|xml))/i.test(head.contentType);
    const body = isText ? buf.toString("utf8") : null;
    if (body !== null) this.keepPreview(id, { at: Date.now(), html: body, finalUrl: head.finalUrl, contentType: head.contentType });
    this.log.info({ id, country, host: checked.host, bytes: size, ms: totalMs, sandbox }, "localview fetch");

    return {
      id,
      url: checked.url.toString(),
      finalUrl: head.finalUrl,
      country,
      status: head.status,
      contentType: head.contentType,
      headers: head.headers,
      preview: body !== null ? { path: `/api/localview/view/${id}`, rawPath: `/api/localview/view/${id}?raw=1` } : null,
      truncated: size >= this.opts.maxBytes,
      bytes: size,
      timing: { firstByteMs, totalMs },
      exit: {
        country: session.exit?.country ?? null,
        network: networkName(session.exit?.org ?? null),
        city: session.exit?.city ?? null,
        ip: maskIp(session.exit?.ip ?? session.info.remoteIp),
        verified: session.exit?.verified ?? false,
        client: session.info.client,
      },
      sharer: session.pubkey.slice(0, 10) + "…" + session.pubkey.slice(-6),
      facts: body ? pageFacts(body, head.headers["content-language"]) : { title: null, lang: null, prices: [], currency: null },
      billing: { mode: sandbox ? "sandbox" : "buyer", costShannons: cost.toString(), sharerEarnedShannons: earned.toString(), pricePerMiB: this.opts.buyerPricePerMiB.toString() },
      payments: payments.map((p) => ({ paymentHash: p.payment_hash, amount: p.amount, fee: p.fee, latencyMs: p.latency_ms })),
    };
  }
}
