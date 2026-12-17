import { z } from "zod";
import { normalizePeerAddr, PEER_ADDR_RE } from "@perbyte/protocol";

const Env = z.object({
  PERBYTE_GATEWAY_URL: z.string().url().default("http://127.0.0.1:8080"),
  PERBYTE_FIBER_RPC: z.string().url().default("http://127.0.0.1:8247"),
  /** ISO 3166-1 alpha-2 country of this home connection. */
  PERBYTE_COUNTRY: z.string().regex(/^[A-Za-z]{2}$/).default("NG").transform((s) => s.toUpperCase()),
  PERBYTE_TIMEZONE: z.string().default(Intl.DateTimeFormat().resolvedOptions().timeZone || "UTC"),
  PERBYTE_AGENT_DB: z.string().default("data/sharer-agent.db"),
  /** Local API for the sharer app. Bound to loopback only: it controls the agent. */
  PERBYTE_AGENT_UI_PORT: z.coerce.number().int().default(7777),
  /**
   * Extra browser origins allowed to control this agent. The gateway's own origin is always
   * allowed, since the sharer dashboard is served from there.
   */
  PERBYTE_CORS_ORIGINS: z.string().default("http://localhost:5173,http://127.0.0.1:5173"),
  /**
   * Fiber address of the network's hub (LSP), e.g. /ip4/203.0.113.7/tcp/8238/p2p/Qm...
   * The agent asks its node to connect to it at startup, so payment channels come back up
   * after the hub moves or restarts.
   */
  PERBYTE_HUB_ADDR: z.string().transform(normalizePeerAddr).pipe(z.string().regex(PEER_ADDR_RE, "expected /ip4/<host>/tcp/<port>/p2p/<peer id>")).optional(),
  PERBYTE_INVOICE_EXPIRY_S: z.coerce.number().int().min(60).default(600),
  /** A due invoice unpaid this long is cancelled and re-issued. */
  PERBYTE_STALE_INVOICE_MS: z.coerce.number().int().min(1_000).default(15_000),
  /** Days the agent keeps its local log of destinations and per-invoice earnings rows. */
  PERBYTE_RETENTION_DAYS: z.coerce.number().int().min(1).max(3650).default(30),
  PERBYTE_LOG_LEVEL: z.enum(["trace", "debug", "info", "warn", "error"]).default("info"),
});

export type AgentConfig = ReturnType<typeof loadConfig>;

export function loadConfig(env: NodeJS.ProcessEnv = process.env) {
  const r = Env.safeParse(env);
  if (!r.success) throw new Error(`Invalid sharer agent configuration:\n${z.prettifyError(r.error)}`);
  const e = r.data;
  const gw = new URL(e.PERBYTE_GATEWAY_URL);
  const tunnelUrl = new URL("/tunnel", gw);
  tunnelUrl.protocol = gw.protocol === "https:" ? "wss:" : "ws:";
  return {
    gatewayUrl: gw.toString().replace(/\/$/, ""),
    tunnelUrl: tunnelUrl.toString(),
    fiberRpc: e.PERBYTE_FIBER_RPC,
    country: e.PERBYTE_COUNTRY,
    timezone: e.PERBYTE_TIMEZONE,
    dbPath: e.PERBYTE_AGENT_DB,
    ui: { port: e.PERBYTE_AGENT_UI_PORT, corsOrigins: [...new Set([gw.origin, ...e.PERBYTE_CORS_ORIGINS.split(",").map((s) => s.trim()).filter(Boolean)])] },
    hubAddr: e.PERBYTE_HUB_ADDR ?? null,
    invoiceExpirySeconds: e.PERBYTE_INVOICE_EXPIRY_S,
    staleInvoiceMs: e.PERBYTE_STALE_INVOICE_MS,
    retentionDays: e.PERBYTE_RETENTION_DAYS,
    logLevel: e.PERBYTE_LOG_LEVEL,
  };
}

export const AGENT_VERSION = "0.1.0";
