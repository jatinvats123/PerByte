import { z } from "zod";
import { normalizePeerAddr, PEER_ADDR_RE } from "@perbyte/protocol";

// All gateway settings come from the environment (PERBYTE_*), validated at startup.
// Defaults match the local testnet topology in scripts/topology.ts.
const Env = z.object({
  PERBYTE_ENV: z.enum(["development", "production", "test"]).default("development"),
  PERBYTE_API_PORT: z.coerce.number().int().default(8080),
  PERBYTE_API_HOST: z.string().default("127.0.0.1"),
  /** Port buyers point their HTTP(S) proxy settings at. */
  PERBYTE_PROXY_PORT: z.coerce.number().int().default(8890),
  PERBYTE_PROXY_HOST: z.string().default("127.0.0.1"),
  /**
   * TLS certificate and key (PEM files) for the buyer proxy. When set, buyers connect with
   * https:// proxy URLs, so their API key never crosses the network in clear text. Files are
   * re-read hourly, so a renewed certificate is picked up without a restart.
   */
  PERBYTE_PROXY_TLS_CERT: z.string().optional(),
  PERBYTE_PROXY_TLS_KEY: z.string().optional(),
  /** Proxy address shown to buyers, e.g. https://perbyte.example.com:8890. Defaults to the bind address. */
  PERBYTE_PUBLIC_PROXY_URL: z.string().url().optional(),
  PERBYTE_DB: z.string().default("data/gateway.db"),
  PERBYTE_FIBER_RPC: z.string().url().default("http://127.0.0.1:8227"),
  PERBYTE_FIBER_CURRENCY: z.enum(["Fibt", "Fibb", "Fibd"]).default("Fibt"),
  /** Bytes per payment tick. */
  PERBYTE_TICK_BYTES: z.coerce.number().int().min(64 * 1024).default(1024 * 1024),
  /** What the gateway pays a sharer per MiB, in shannons. */
  PERBYTE_SHARER_PRICE_PER_MIB: z.coerce.bigint().default(1_000_000n),
  /** What a buyer is charged per MiB, in shannons. */
  PERBYTE_BUYER_PRICE_PER_MIB: z.coerce.bigint().default(3_000_000n),
  PERBYTE_CREDIT_TICKS: z.coerce.number().int().min(0).max(16).default(1),
  /** Ticks paid ahead of traffic so fast transfers never wait on payment latency. */
  PERBYTE_PREPAY_TICKS: z.coerce.number().int().min(1).max(16).default(3),
  PERBYTE_CUTOFF_MS: z.coerce.number().int().min(500).default(5000),
  /** Open tunnels per buyer. Billing flushes once a second, so this also bounds overspend. */
  PERBYTE_MAX_STREAMS_PER_BUYER: z.coerce.number().int().min(1).max(10_000).default(32),
  /** Close a tunnel after this long with no bytes in either direction. */
  PERBYTE_STREAM_IDLE_MS: z.coerce.number().int().min(1_000).default(300_000),
  /** Admin API token (buyer review). Required in production. */
  PERBYTE_ADMIN_TOKEN: z.string().min(16).optional(),
  /** Allowed browser origins for the web app. */
  PERBYTE_CORS_ORIGINS: z.string().default("http://localhost:5173,http://127.0.0.1:5173"),
  /** Hub (LSP) address the gateway's own node keeps a connection to, e.g. on the internal network. */
  PERBYTE_HUB_ADDR: z.string().transform(normalizePeerAddr).pipe(z.string().regex(PEER_ADDR_RE, "expected /ip4/<host>/tcp/<port>/p2p/<peer id>")).optional(),
  /** Hub address sharers' nodes connect to (public), shown on the website's setup steps. */
  PERBYTE_PUBLIC_HUB_ADDR: z.string().transform(normalizePeerAddr).pipe(z.string().regex(PEER_ADDR_RE, "expected /ip4/<host>/tcp/<port>/p2p/<peer id>")).optional(),
  PERBYTE_LOG_LEVEL: z.enum(["trace", "debug", "info", "warn", "error"]).default("info"),
});

export type GatewayConfig = ReturnType<typeof loadConfig>;

export function loadConfig(env: NodeJS.ProcessEnv = process.env) {
  const parsed = Env.safeParse(env);
  if (!parsed.success) throw new Error(`Invalid gateway configuration:\n${z.prettifyError(parsed.error)}`);
  const e = parsed.data;
  if (e.PERBYTE_ENV === "production" && !e.PERBYTE_ADMIN_TOKEN) throw new Error("PERBYTE_ADMIN_TOKEN is required in production");
  if (!!e.PERBYTE_PROXY_TLS_CERT !== !!e.PERBYTE_PROXY_TLS_KEY) throw new Error("Set both PERBYTE_PROXY_TLS_CERT and PERBYTE_PROXY_TLS_KEY, or neither");
  if (e.PERBYTE_ENV === "production" && !e.PERBYTE_PROXY_TLS_CERT && !["127.0.0.1", "localhost", "::1"].includes(e.PERBYTE_PROXY_HOST)) {
    throw new Error("In production the buyer proxy must use TLS (PERBYTE_PROXY_TLS_CERT/KEY) when it listens beyond loopback");
  }
  const tls = e.PERBYTE_PROXY_TLS_CERT ? { cert: e.PERBYTE_PROXY_TLS_CERT, key: e.PERBYTE_PROXY_TLS_KEY! } : null;
  const publicProxy = new URL(e.PERBYTE_PUBLIC_PROXY_URL ?? `${tls ? "https" : "http"}://${e.PERBYTE_PROXY_HOST}:${e.PERBYTE_PROXY_PORT}`);
  if (e.PERBYTE_BUYER_PRICE_PER_MIB <= e.PERBYTE_SHARER_PRICE_PER_MIB) {
    throw new Error("PERBYTE_BUYER_PRICE_PER_MIB must exceed PERBYTE_SHARER_PRICE_PER_MIB (otherwise every MiB loses money)");
  }
  const sharerPricePerTick = (e.PERBYTE_SHARER_PRICE_PER_MIB * BigInt(e.PERBYTE_TICK_BYTES)) / BigInt(1024 * 1024);
  return {
    env: e.PERBYTE_ENV,
    api: { host: e.PERBYTE_API_HOST, port: e.PERBYTE_API_PORT, corsOrigins: e.PERBYTE_CORS_ORIGINS.split(",").map((s) => s.trim()).filter(Boolean) },
    proxy: {
      host: e.PERBYTE_PROXY_HOST,
      port: e.PERBYTE_PROXY_PORT,
      tls,
      /** What buyers put in their proxy settings. */
      public: { scheme: publicProxy.protocol.replace(":", "") as "http" | "https", host: publicProxy.hostname, port: Number(publicProxy.port || (publicProxy.protocol === "https:" ? 443 : 80)) },
      maxStreamsPerBuyer: e.PERBYTE_MAX_STREAMS_PER_BUYER,
      idleMs: e.PERBYTE_STREAM_IDLE_MS,
    },
    dbPath: e.PERBYTE_DB,
    fiber: { rpc: e.PERBYTE_FIBER_RPC, currency: e.PERBYTE_FIBER_CURRENCY },
    pricing: { sharerPricePerMiB: e.PERBYTE_SHARER_PRICE_PER_MIB, buyerPricePerMiB: e.PERBYTE_BUYER_PRICE_PER_MIB },
    terms: {
      tickBytes: e.PERBYTE_TICK_BYTES,
      pricePerTick: sharerPricePerTick.toString(),
      creditTicks: e.PERBYTE_CREDIT_TICKS,
      prepayTicks: e.PERBYTE_PREPAY_TICKS,
      cutoffMs: e.PERBYTE_CUTOFF_MS,
      currency: e.PERBYTE_FIBER_CURRENCY,
    },
    adminToken: e.PERBYTE_ADMIN_TOKEN ?? null,
    hub: { addr: e.PERBYTE_HUB_ADDR ?? null, publicAddr: e.PERBYTE_PUBLIC_HUB_ADDR ?? null },
    logLevel: e.PERBYTE_LOG_LEVEL,
  };
}
