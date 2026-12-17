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

export const AgentMessage = z.discriminatedUnion("type", [Hello, Opened, OpenFailed, Invoice, AgentState, Close]);
export const GatewayMessage = z.discriminatedUnion("type", [Welcome, Open, Paid, Reject, Close]);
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
