import { Hono, type Context } from "hono";
import { cors } from "hono/cors";
import { z } from "zod";
import { Category, validatePattern } from "@perbyte/protocol";
import { FiberClient, hexToBigInt, hexToNumber } from "@perbyte/fiber";
import type { Repo } from "../repo.ts";
import type { TunnelServer } from "../tunnel/server.ts";
import type { GatewayConfig } from "../config.ts";
import type { Logger } from "../log.ts";
import type { BuyerRow } from "../repo.ts";
import type { TopupDesk } from "../topups.ts";
import type { Paymaster } from "../paymaster.ts";
import { getConnInfo } from "@hono/node-server/conninfo";
import crypto from "node:crypto";
import { LocalViewError, type LocalView } from "../localview.ts";
import { maskIp, networkName } from "../exit.ts";

export interface ApiDeps {
  config: GatewayConfig;
  repo: Repo;
  tunnels: TunnelServer;
  fiber: Pick<FiberClient, "nodeInfo" | "listChannels">;
  topups: TopupDesk;
  paymaster: Paymaster;
  localview?: LocalView;
  log: Logger;
}


const pubkeyHex = z.string().regex(/^(0x)?[0-9a-fA-F]{66}$/).transform((s) => s.replace(/^0x/, "").toLowerCase());
const country = z.string().regex(/^[A-Za-z]{2}$/).transform((s) => s.toUpperCase());

const RegisterSharer = z.object({ fiberPubkey: pubkeyHex, country });
const LocalViewFetch = z.object({
  url: z.string().trim().max(2048),
  country,
});

const BuyerSignup = z.object({
  company: z.string().trim().min(2).max(120),
  website: z.string().trim().url().max(200),
  contactName: z.string().trim().min(2).max(120),
  contactEmail: z.string().trim().email().max(200),
  country,
  category: Category,
  useCase: z.string().trim().min(20, "describe the use case in at least 20 characters").max(2000),
  patterns: z.array(z.string().trim().toLowerCase()).min(1).max(50),
});

const Review = z.object({
  status: z.enum(["approved", "rejected", "suspended"]),
  note: z.string().trim().max(500).optional(),
});

async function body<T>(c: Context, schema: z.ZodType<T>): Promise<{ ok: true; data: T } | { ok: false; res: Response }> {
  let raw: unknown;
  try {
    raw = await c.req.json();
  } catch {
    return { ok: false, res: c.json({ error: "invalid_json" }, 400) };
  }
  const r = schema.safeParse(raw);
  if (!r.success) return { ok: false, res: c.json({ error: "invalid_request", details: z.flattenError(r.error as z.ZodError<any>) }, 400) };
  return { ok: true, data: r.data };
}

export function createApi({ config, repo, tunnels, fiber, topups, paymaster, localview, log }: ApiDeps) {
  // Sandbox visitors are told apart by a salted hash of their address (never stored in clear).
  const visitorSalt = crypto.randomBytes(16).toString("hex");
  const visitorOf = (c: Context): string => {
    const fwd = config.trustProxy ? (c.req.header("x-forwarded-for") ?? "").split(",").map((s) => s.trim()).filter(Boolean).pop() : undefined;
    let ip = fwd;
    if (!ip) {
      try { ip = getConnInfo(c).remote.address; } catch { ip = "unknown"; }
    }
    return crypto.createHash("sha256").update(visitorSalt + (ip ?? "unknown")).digest("hex").slice(0, 32);
  };
  const app = new Hono();
  app.use("/api/*", cors({ origin: config.api.corsOrigins, allowHeaders: ["Content-Type", "Authorization"], allowMethods: ["GET", "POST", "PUT", "DELETE"] }));
  app.onError((err, c) => {
    log.error({ err: err.message, path: c.req.path }, "api error");
    return c.json({ error: "internal_error" }, 500);
  });

  // ── Health ────────────────────────────────────────────────────────────────
  app.get("/health", async (c) => {
    let node: Record<string, unknown>;
    try {
      const info = await fiber.nodeInfo();
      node = { ok: true, version: info.version, pubkey: info.pubkey, channels: hexToNumber(info.channel_count), peers: hexToNumber(info.peers_count) };
    } catch (err) {
      node = { ok: false, error: (err as Error).message };
    }
    return c.json({ ok: node.ok === true, fiber: node, sharersOnline: tunnels.list().length, terms: config.terms }, node.ok ? 200 : 503);
  });

  // ── Public network stats (landing page) ──────────────────────────────────
  app.get("/api/network", (c) => {
    const sessions = tunnels.list();
    const byCountry: Record<string, number> = {};
    for (const s of sessions) byCountry[s.country] = (byCountry[s.country] ?? 0) + 1;
    return c.json({
      sharersOnline: sessions.length,
      sharersAvailable: sessions.filter((s) => !s.paused).length,
      byCountry,
      pricing: {
        sharerPerMiB: config.pricing.sharerPricePerMiB.toString(),
        buyerPerMiB: config.pricing.buyerPricePerMiB.toString(),
        currency: config.fiber.currency,
      },
      proxy: config.proxy.public,
      /** Where a new sharer's Fiber node should connect (null in local development). */
      hub: config.hub.publicAddr,
      /** Where a browser sharer's in-extension Fiber node connects (wss). */
      hubWss: config.hub.wssAddr,
      sharers: sessions.map((s) => ({
        country: s.country,
        declaredCountry: s.declaredCountry,
        network: networkName(s.exit?.org ?? null),
        verified: s.exit?.verified ?? false,
        client: s.info.client,
        capabilities: s.info.capabilities,
        liquidity: s.liquidity,
        paused: s.paused,
      })),
    });
  });

  // ── LocalView ────────────────────────────────────────────────────────────
  app.get("/api/localview/countries", (c) => {
    if (!localview) return c.json({ error: "not_enabled" }, 404);
    return c.json({ countries: localview.countries(), pricePerMiB: config.pricing.buyerPricePerMiB.toString(), maxBytes: config.localview.maxBytes });
  });
  app.post("/api/localview/fetch", async (c) => {
    if (!localview) return c.json({ error: "not_enabled" }, 404);
    const b = await body(c, LocalViewFetch);
    if (!b.ok) return b.res;
    // With a buyer API key the fetch is billed to that buyer; without one it uses the free sandbox.
    const auth = c.req.header("authorization");
    let buyerRow: BuyerRow | null = null;
    if (auth) {
      const key = /^Bearer\s+(\S+)$/i.exec(auth)?.[1];
      buyerRow = key ? repo.buyerByApiKey(key) : null;
      if (!buyerRow || buyerRow.status !== "approved") return c.json({ error: "unauthorized" }, 401);
    }
    try {
      const r = await localview.fetch({ url: b.data.url, country: b.data.country, buyer: buyerRow, visitor: visitorOf(c) });
      return c.json(r);
    } catch (err) {
      if (err instanceof LocalViewError) return c.json({ error: err.code, message: err.message }, err.status);
      throw err;
    }
  });
  // The fetched page, for the website's preview frame. Its own CSP: no scripts (sandbox), no
  // connections, only images, styles and fonts from https. Framing is limited to this site.
  app.get("/api/localview/view/:id", (c) => {
    if (!localview) return c.text("not found", 404);
    const p = localview.preview(c.req.param("id"), c.req.query("raw") === "1");
    if (!p) return c.text("This preview has expired. Fetch the page again.", 404);
    c.header("Content-Type", p.contentType);
    c.header("Content-Security-Policy", "default-src 'none'; img-src https: data:; style-src https: 'unsafe-inline'; font-src https: data:; media-src https:; sandbox; frame-ancestors 'self'");
    c.header("X-Frame-Options", "SAMEORIGIN");
    c.header("X-Content-Type-Options", "nosniff");
    c.header("Referrer-Policy", "no-referrer");
    c.header("Cache-Control", "private, max-age=1800");
    return c.body(p.body);
  });
  app.get("/api/localview/usage", (c) => {
    if (!localview) return c.json({ error: "not_enabled" }, 404);
    const used = repo.localViewUsage(visitorOf(c), Date.now() - 86_400_000);
    return c.json({ ...used, limits: { fetches: config.localview.sandboxFetchesPerDay, bytes: config.localview.sandboxBytesPerDay } });
  });

  // ── Sharers ──────────────────────────────────────────────────────────────
  app.post("/api/sharers/register", async (c) => {
    const b = await body(c, RegisterSharer);
    if (!b.ok) return b.res;
    const token = repo.registerSharer(b.data.fiberPubkey, b.data.country);
    log.info({ sharer: b.data.fiberPubkey.slice(0, 12), country: b.data.country }, "sharer registered");
    return c.json({ token, terms: config.terms });
  });

  // ── Buyers ───────────────────────────────────────────────────────────────
  app.post("/api/buyers", async (c) => {
    const b = await body(c, BuyerSignup);
    if (!b.ok) return b.res;
    const bad = b.data.patterns.map((p) => [p, validatePattern(p)] as const).filter(([, e]) => e);
    if (bad.length) return c.json({ error: "invalid_patterns", details: Object.fromEntries(bad) }, 400);
    const id = repo.createBuyer(b.data);
    log.info({ buyer: id, company: b.data.company, category: b.data.category }, "buyer signed up (pending review)");
    return c.json({ id, status: "pending" }, 201);
  });

  // ── Buyer (API key) ──────────────────────────────────────────────────────
  const buyer = new Hono<{ Variables: { buyer: BuyerRow } }>();
  buyer.use("*", async (c, next) => {
    const key = /^Bearer\s+(\S+)$/.exec(c.req.header("Authorization") ?? "")?.[1];
    const b = key ? repo.buyerByApiKey(key) : null;
    if (!b) return c.json({ error: "unauthorized" }, 401);
    if (b.status !== "approved") return c.json({ error: `buyer_${b.status}` }, 403);
    c.set("buyer", b);
    await next();
  });
  /** Replaces the caller's API key. The old key stops working immediately; open tunnels keep running. */
  buyer.post("/keys/rotate", (c) => {
    const current = /^Bearer\s+(\S+)$/.exec(c.req.header("Authorization") ?? "")![1]!;
    const next = repo.rotateApiKey(current);
    if (!next) return c.json({ error: "unauthorized" }, 401);
    log.info({ buyer: c.get("buyer").id, prefix: next.prefix }, "api key rotated");
    return c.json({ apiKey: next.key, prefix: next.prefix });
  });

  buyer.get("/me", (c) => {
    const b = c.get("buyer");
    const usage = repo.db.prepare(
      "SELECT COUNT(*) AS streams, COALESCE(SUM(bytes_up + bytes_down), 0) AS bytes FROM streams WHERE buyer_id = ? AND opened_at >= ?",
    ).get(b.id, Date.now() - 86_400_000) as { streams: number; bytes: number };
    return c.json({
      id: b.id,
      company: b.company,
      category: b.category,
      balance: repo.buyerBalance(b.id).toString(),
      pricePerMiB: config.pricing.buyerPricePerMiB.toString(),
      allowlist: { approved: repo.allowlist(b.id), pending: repo.allowlist(b.id, "pending") },
      last24h: usage,
      proxy: config.proxy.public,
      /** Where a new sharer's Fiber node should connect (null in local development). */
      hub: config.hub.publicAddr,
    });
  });
  buyer.get("/streams", (c) => c.json(repo.db.prepare(
    "SELECT id, host, port, opened_at, closed_at, bytes_up, bytes_down, close_reason FROM streams WHERE buyer_id = ? ORDER BY id DESC LIMIT 100",
  ).all(c.get("buyer").id)));
  buyer.get("/ledger", (c) => c.json(repo.db.prepare(
    "SELECT kind, amount, bytes, ref, created_at FROM buyer_ledger WHERE buyer_id = ? ORDER BY id DESC LIMIT 100",
  ).all(c.get("buyer").id)));
  buyer.post("/topups", async (c) => {
    const b = await body(c, z.object({ amount: z.string().regex(/^[0-9]+$/, "amount in shannons, as a decimal string") }));
    if (!b.ok) return b.res;
    try {
      const t = await topups.create(c.get("buyer").id, BigInt(b.data.amount));
      return c.json(t, 201);
    } catch (err) {
      if (err instanceof RangeError) return c.json({ error: "invalid_amount", message: err.message }, 400);
      throw err;
    }
  });
  buyer.get("/topups", (c) => c.json(topups.list(c.get("buyer").id)));
  buyer.get("/topups/:hash", (c) => {
    const t = topups.get(c.req.param("hash"), c.get("buyer").id);
    return t ? c.json(t) : c.json({ error: "not_found" }, 404);
  });
  app.route("/api/buyer", buyer);

  // ── Admin (buyer review) ─────────────────────────────────────────────────
  const admin = new Hono();
  admin.use("*", async (c, next) => {
    const expected = config.adminToken;
    if (!expected) {
      if (config.env !== "development") return c.json({ error: "admin_disabled" }, 403);
    } else if (c.req.header("Authorization") !== `Bearer ${expected}`) {
      return c.json({ error: "unauthorized" }, 401);
    }
    await next();
  });
  admin.get("/buyers", (c) => {
    const status = c.req.query("status") as Parameters<Repo["listBuyers"]>[0];
    return c.json(repo.listBuyers(status).map((b) => ({ ...b, patterns: { approved: repo.allowlist(b.id), pending: repo.allowlist(b.id, "pending") } })));
  });
  admin.post("/buyers/:id/review", async (c) => {
    const buyer = repo.getBuyer(c.req.param("id"));
    if (!buyer) return c.json({ error: "not_found" }, 404);
    const b = await body(c, Review);
    if (!b.ok) return b.res;
    repo.reviewBuyer(buyer.id, b.data.status, b.data.note ?? null);
    const key = b.data.status === "approved" && buyer.status !== "approved" ? repo.createApiKey(buyer.id) : null;
    log.info({ buyer: buyer.id, status: b.data.status }, "buyer reviewed");
    return c.json({ id: buyer.id, status: b.data.status, apiKey: key?.key ?? null });
  });
  admin.get("/overview", async (c) => {
    const p = repo.payoutStats();
    // Liquidity: what the gateway can still pay out (sharers) and take in (top-ups) over Fiber.
    let liquidity: { ok: true; spendable: string; receivable: string; channels: number; ticksLeft: number } | { ok: false; error: string };
    try {
      const ready = (await fiber.listChannels({})).filter((ch) => ch.state.state_name === "ChannelReady");
      const spendable = ready.reduce((s, ch) => s + hexToBigInt(ch.local_balance), 0n);
      const receivable = ready.reduce((s, ch) => s + hexToBigInt(ch.remote_balance), 0n);
      const perTick = BigInt(config.terms.pricePerTick);
      liquidity = { ok: true, spendable: spendable.toString(), receivable: receivable.toString(), channels: ready.length, ticksLeft: Number(spendable / perTick) };
    } catch (err) {
      liquidity = { ok: false, error: (err as Error).message };
    }
    return c.json({
      sharers: tunnels.list().map((s) => ({
        session: s.id, pubkey: s.pubkey, country: s.country, paused: s.paused, reason: s.pauseReason,
        streams: s.activeStreams, bytes: s.observedBytes, ticksPaid: s.guard.ticksPaid, earned: s.earned.toString(), since: s.startedAt,
      })),
      // Totals come from the payouts table (survive restarts); `refused` counts since this process started.
      payouts: { paid: p.paid, failed: p.failed, amount: p.amount.toString(), fees: p.fees.toString(), p50: p.p50, p95: p.p95, refused: paymaster.stats.refused },
      buyers: repo.db.prepare("SELECT status, COUNT(*) AS n FROM buyers GROUP BY status").all(),
      liquidity,
      /** Prepaid buyer balances: service the gateway still owes. */
      buyerBalances: repo.totalBuyerBalances().toString(),
    });
  });
  app.route("/api/admin", admin);

  return app;
}
