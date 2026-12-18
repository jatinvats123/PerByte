// Control messages exchanged over the sharer ⇄ gateway WebSocket tunnel (JSON text frames).
// Stream payload bytes travel separately as binary frames (see frames.ts).
//
// Session lifecycle:
//   agent  → hello        (identity, Fiber pubkey, country, sharing settings)
//   gateway→ welcome      (session id + payment terms: tick size, price, credit)
//   gateway→ open         (buyer stream to host:port)      agent → opened | open_failed
//   both   → close        (stream finished or refused)
//   agent  → invoice      (Fiber invoice for tick `seq`)   gateway pays it → paid
//   agent  → state        (paused/resumed + reason, counters) so the gateway stops routing
//   gateway→ fetch        (buyer wants one public https URL fetched)  agent → fetch_head | open_failed,
//                          then the body as DATA frames on the same stream id, then close
//   gateway→ liquidity    (progress of the payment channel the hub opens for this sharer)
import { z } from "zod";

export const PROTOCOL_VERSION = 1;

const hex = z.string().regex(/^0x[0-9a-fA-F]*$/, "expected 0x hex");
const pubkey = z.string().regex(/^(0x)?[0-9a-fA-F]{66}$/, "expected 33-byte compressed pubkey hex");
const streamId = z.number().int().min(1).max(0xffff_ffff);
const host = z.string().min(1).max(253);
const port = z.number().int().min(1).max(65535);

export const PauseReason = z.enum(["unpaid", "daily_cap", "outside_hours", "user", "shutdown"]);
export type PauseReason = z.infer<typeof PauseReason>;

export const Category = z.enum([
  "ad_verification",
  "price_monitoring",
  "app_qa",
  "market_research",
  "seo_monitoring",
  "other",
]);
export type Category = z.infer<typeof Category>;

export const SharingSettings = z.object({
  /** Bytes per UTC day the sharer allows; 0 = unlimited. */
  dailyCapBytes: z.number().int().min(0),
  /** Hours of the day (0–23, sharer's local time) sharing is allowed. Empty = always. */
  allowedHours: z.array(z.number().int().min(0).max(23)).max(24),
  /** IANA timezone used to evaluate allowedHours, e.g. "Africa/Lagos". */
  timezone: z.string().min(1).max(64),
  /** Buyer use-case categories this sharer refuses. */
  blockedCategories: z.array(Category),
  maxStreams: z.number().int().min(1).max(512),
});
export type SharingSettings = z.infer<typeof SharingSettings>;

export const PaymentTerms = z.object({
  tickBytes: z.number().int().min(64 * 1024),
  /** Amount per tick in shannons (decimal string; u128 does not fit a JS number). */
  pricePerTick: z.string().regex(/^\d+$/),
  /** Ticks the sharer serves before the first payment / beyond paid ticks. */
  creditTicks: z.number().int().min(0).max(16),
  /**
   * Ticks the gateway pays ahead of traffic, and so how many invoices the agent keeps outstanding.
   * Hides payment latency on fast transfers; the gateway (not the sharer) carries this exposure.
   */
  prepayTicks: z.number().int().min(1).max(16).default(1),
  /** How long the sharer waits for payment past its allowance before cutting streams. */
  cutoffMs: z.number().int().min(500).max(120_000),
  currency: z.enum(["Fibt", "Fibb", "Fibd"]),
});
export type PaymentTerms = z.infer<typeof PaymentTerms>;

/**
 * What a sharer can relay. "connect": raw TCP tunnels (HTTP CONNECT), only a desktop agent can do this.
 * "fetch": single HTTPS requests the sharer makes itself, which is all a browser extension can do.
 */
export const Capability = z.enum(["connect", "fetch"]);
export type Capability = z.infer<typeof Capability>;

/** A CKB lock script, as fnn and CCC print it. */
export const LockScript = z.object({
  code_hash: hex,
  hash_type: z.enum(["type", "data", "data1", "data2"]),
  args: hex,
});
export type LockScript = z.infer<typeof LockScript>;

/** Largest body a single fetch job may return. */
export const MAX_FETCH_BYTES = 16 * 1024 * 1024;

// ── agent → gateway ─────────────────────────────────────────────────────────
export const Hello = z.object({
  type: z.literal("hello"),
  protocol: z.literal(PROTOCOL_VERSION),
  agentVersion: z.string().max(32),
  /** Sharer's Fiber node identity; also its stable sharer id. */
  fiberPubkey: pubkey,
  /** ISO 3166-1 alpha-2 country the sharer's connection is in. */
  country: z.string().regex(/^[A-Z]{2}$/),
  settings: SharingSettings,
  /** Proof the agent controls fiberPubkey is out of scope for v1; token from sharer registration. */
  token: z.string().min(16).max(128),
  capabilities: z.array(Capability).min(1).max(4).default(["connect"]),
  client: z.enum(["agent", "browser"]).default("agent"),
  /**
   * The on-chain lock of the sharer node's wallet. Lets the operator sponsor the small deposit a
   * node needs to accept its first payment channel (testnet), so a new sharer needs no CKB.
   */
  wallet: z.object({ lock: LockScript }).optional(),
});

export const Opened = z.object({ type: z.literal("opened"), streamId });
export const OpenFailed = z.object({ type: z.literal("open_failed"), streamId, reason: z.string().max(200) });

export const Invoice = z.object({
  type: z.literal("invoice"),
  seq: z.number().int().min(1),
  invoice: z.string().min(10).max(4096),
  paymentHash: hex,
  amount: z.string().regex(/^\d+$/),
});

export const FetchHead = z.object({
  type: z.literal("fetch_head"),
  streamId,
  status: z.number().int().min(100).max(599),
  /** URL after redirects. */
  finalUrl: z.string().url().max(2048),
  contentType: z.string().max(200),
  /** A few response headers useful to the buyer (content-language, cache-control, ...). */
  headers: z.record(z.string().max(64), z.string().max(512)).default({}),
});

export const AgentState = z.object({
  type: z.literal("state"),
  paused: z.boolean(),
  reason: PauseReason.nullable(),
  bytesServed: z.number().int().min(0),
  ticksPaid: z.number().int().min(0),
  settings: SharingSettings.optional(),
});

// ── gateway → agent ─────────────────────────────────────────────────────────
export const Welcome = z.object({
  type: z.literal("welcome"),
  protocol: z.literal(PROTOCOL_VERSION),
  sessionId: z.string().min(8).max(64),
  terms: PaymentTerms,
});

export const Open = z.object({
  type: z.literal("open"),
  streamId,
  host,
  port,
  category: Category,
  /** Opaque buyer reference so the sharer's activity log can group streams; not the buyer identity. */
  buyerRef: z.string().max(32),
});

export const Fetch = z.object({
  type: z.literal("fetch"),
  streamId,
  url: z.string().url().max(2048).refine((u) => u.startsWith("https://"), "https only"),
  category: Category,
  buyerRef: z.string().max(32),
  /** The sharer stops reading the body past this many bytes. */
  maxBytes: z.number().int().min(1).max(MAX_FETCH_BYTES),
  /**
   * Failover: another sharer dropped mid-download, so fetch only the rest (Range: bytes=from-),
   * and only if the resource is unchanged (If-Range: the first response's ETag or Last-Modified).
   * Sharers that ignore it answer 200 with the whole body; the gateway then starts over.
   */
  resume: z.object({ from: z.number().int().min(1).max(MAX_FETCH_BYTES), ifRange: z.string().min(1).max(512) }).optional(),
});

export const LiquidityState = z.enum(["checking", "waiting_peer", "sponsoring", "opening", "ready", "failed", "unavailable"]);
export type LiquidityState = z.infer<typeof LiquidityState>;

export const Liquidity = z.object({
  type: z.literal("liquidity"),
  state: LiquidityState,
  detail: z.string().max(300).optional(),
  /** CKB transaction hashes the sharer can look up on the explorer. */
  sponsorTx: hex.optional(),
  fundingTx: hex.optional(),
});

export const Paid = z.object({
  type: z.literal("paid"),
  seq: z.number().int().min(1),
  paymentHash: hex,
  /** Gateway-observed payment latency, for display. */
  latencyMs: z.number().min(0),
});

export const Reject = z.object({ type: z.literal("reject"), reason: z.string().max(200) });

// ── both directions ─────────────────────────────────────────────────────────
export const Close = z.object({ type: z.literal("close"), streamId, reason: z.string().max(200).optional() });

export const AgentMessage = z.discriminatedUnion("type", [Hello, Opened, OpenFailed, FetchHead, Invoice, AgentState, Close]);
export const GatewayMessage = z.discriminatedUnion("type", [Welcome, Open, Fetch, Liquidity, Paid, Reject, Close]);
export type AgentMessage = z.infer<typeof AgentMessage>;
export type GatewayMessage = z.infer<typeof GatewayMessage>;

export type Result<T> = { ok: true; value: T } | { ok: false; error: string };

function parseWith<T>(schema: z.ZodType<T>, text: string): Result<T> {
  let raw: unknown;
  try {
    raw = JSON.parse(text);
  } catch {
    return { ok: false, error: "not JSON" };
  }
  const r = schema.safeParse(raw);
  return r.success ? { ok: true, value: r.data } : { ok: false, error: z.prettifyError(r.error) };
}

export const parseAgentMessage = (text: string) => parseWith(AgentMessage, text);
export const parseGatewayMessage = (text: string) => parseWith(GatewayMessage, text);
export const encodeMessage = (m: AgentMessage | GatewayMessage) => JSON.stringify(m);
