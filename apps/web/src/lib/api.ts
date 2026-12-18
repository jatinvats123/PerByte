// Typed client for the gateway API and the sharer's local agent.

export class ApiError extends Error {
  constructor(readonly status: number, readonly code: string, message: string, readonly details?: unknown) {
    super(message);
    this.name = "ApiError";
  }
}

async function request<T>(base: string, method: string, path: string, opts: { body?: unknown; token?: string | null } = {}): Promise<T> {
  let res: Response;
  try {
    res = await fetch(base + path, {
      method,
      headers: {
        ...(opts.body !== undefined ? { "Content-Type": "application/json" } : {}),
        ...(opts.token ? { Authorization: `Bearer ${opts.token}` } : {}),
      },
      body: opts.body === undefined ? undefined : JSON.stringify(opts.body),
    });
  } catch {
    throw new ApiError(0, "unreachable", base === AGENT ? "The PerByte agent on this computer is not running." : "Cannot reach the PerByte gateway.");
  }
  const json = (await res.json().catch(() => ({}))) as { error?: string; message?: string; details?: unknown };
  if (!res.ok) throw new ApiError(res.status, json.error ?? "error", json.message ?? humanError(json.error, res.status), json.details);
  return json as T;
}

function humanError(code: string | undefined, status: number): string {
  switch (code) {
    case "unauthorized": return "That key was not accepted.";
    case "invalid_request": return "Some fields need attention.";
    case "invalid_patterns": return "Some destinations are not valid domains.";
    case "not_found": return "Not found.";
    case "admin_disabled": return "Admin access is disabled on this gateway.";
    case "no_sharer": return "No home connection in that country is sharing right now.";
    case "sandbox_limit": return "Free sandbox limit reached for today.";
    default: return code?.startsWith("buyer_") ? `This account is ${code.slice(6)}.` : `Request failed (${status}).`;
  }
}

/** The web app is served by the gateway's own origin (dev: Vite proxies /api to it). */
const GATEWAY = "";
/**
 * The sharer agent runs on the visitor's own computer. In development Vite proxies /agent to it;
 * a deployed site talks to it directly on loopback (the agent allows the gateway's origin).
 */
export const AGENT: string = import.meta.env.VITE_AGENT_URL ?? (import.meta.env.DEV ? "/agent" : "http://127.0.0.1:7777");

// ── Gateway types ──────────────────────────────────────────────────────────
export interface PaymentTerms {
  tickBytes: number;
  pricePerTick: string;
  creditTicks: number;
  prepayTicks: number;
  cutoffMs: number;
  currency: string;
}

export interface BuyerWalletConfig {
  enabled: boolean;
  fundCkb: number;
  channelCkb: number;
}

export interface NetworkStats {
  sharersOnline: number;
  sharersAvailable: number;
  lastSeenAt: number | null;
  byCountry: Record<string, number>;
  pricing: { sharerPerMiB: string; buyerPerMiB: string; currency: string };
  proxy: ProxyAddress;
  hub: string | null;
  hubWss?: string | null;
  hubPubkey?: string | null;
  buyerWallet?: BuyerWalletConfig;
  sharers?: { country: string; declaredCountry: string; network: string | null; verified: boolean; client: "agent" | "browser"; capabilities: string[]; liquidity: string; paused: boolean }[];
}

// ── LocalView ──────────────────────────────────────────────────────────────
export interface LocalViewCountry { country: string; sharers: number; networks: string[]; verified: number; browser: number }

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
  legs: { sharer: string; country: string; network: string | null; client: "agent" | "browser"; bytes: number; resumedFrom: number | null; outcome: string }[];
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
  preview: { path: string; rawPath: string } | null;
  truncated: boolean;
  bytes: number;
  timing: { firstByteMs: number; totalMs: number };
  exit: { country: string | null; network: string | null; city: string | null; ip: string; verified: boolean; client: "agent" | "browser" };
  sharer: string;
  facts: { title: string | null; lang: string | null; prices: string[]; currency: string | null };
  billing: { mode: "sandbox" | "buyer" | "wallet"; costShannons: string; sharerEarnedShannons: string; pricePerMiB: string };
  payments: { paymentHash: string; preimage?: string | null; amount: string; fee: string | null; latencyMs: number | null }[];
  complete?: boolean;
  /** One per sharer that worked on the fetch; two or more means a sharer dropped and another resumed. */
  legs?: { sharer: string; country: string; network: string | null; client: "agent" | "browser"; bytes: number; resumedFrom: number | null; outcome: string }[];
}

export interface LocalViewOrderInvoice {
  country: string;
  seq: number;
  invoice: string;
  paymentHash: string;
  amount: string;
}

export interface LocalViewOrderCreated {
  orderId: string;
  url: string;
  countries: string[];
  maxBytes: number;
  invoices: LocalViewOrderInvoice[];
  expiresAt: number;
  hopHints?: { pubkey: string; channel_outpoint: string; fee_rate: string; tlc_expiry_delta: string }[];
}

export interface LocalViewOrderTick {
  country: string;
  seq: number;
  paymentHash: string;
  amount: string;
  status: "settled" | "refunded";
  preimage?: string;
}

export interface LocalViewOrderRun {
  orderId: string;
  results: { country: string; ok: boolean; result?: LocalViewResult; error?: string }[];
  ticks: LocalViewOrderTick[];
}

export interface Health {
  ok: boolean;
  fiber: { ok: boolean; version?: string; pubkey?: string; channels?: number; peers?: number; error?: string };
  sharersOnline: number;
  terms: PaymentTerms;
}

export interface BuyerMe {
  id: string;
  company: string;
  category: string;
  balance: string;
  pricePerMiB: string;
  allowlist: { approved: string[]; pending: string[] };
  last24h: { streams: number; bytes: number };
  proxy: ProxyAddress;
}

export interface ProxyAddress {
  scheme: "http" | "https";
  host: string;
  port: number;
}

export interface StreamRow {
  id: number;
  host: string;
  port: number;
  opened_at: number;
  closed_at: number | null;
  bytes_up: number;
  bytes_down: number;
  close_reason: string | null;
}

export interface LedgerRow {
  kind: "topup" | "usage" | "adjustment";
  amount: string;
  bytes: number;
  ref: string | null;
  created_at: number;
}

export interface Topup {
  payment_hash: string;
  amount: string;
  invoice: string;
  status: "open" | "paid" | "expired" | "cancelled";
  created_at: number;
  expires_at: number;
  paid_at: number | null;
}

export interface BuyerSignup {
  company: string;
  website: string;
  contactName: string;
  contactEmail: string;
  country: string;
  category: string;
  useCase: string;
  patterns: string[];
}

export interface AdminBuyer {
  id: string;
  company: string;
  website: string;
  contact_name: string;
  contact_email: string;
  country: string;
  category: string;
  use_case: string;
  status: "pending" | "approved" | "rejected" | "suspended";
  review_note: string | null;
  created_at: number;
  reviewed_at: number | null;
  patterns: { approved: string[]; pending: string[] };
}

export interface AdminOverview {
  sharers: {
    session: string;
    pubkey: string;
    country: string;
    paused: boolean;
    reason: string | null;
    streams: number;
    bytes: number;
    ticksPaid: number;
    earned: string;
    since: number;
  }[];
  /** amount and fees: shannons as decimal strings. */
  payouts: { paid: number; failed: number; refused: number; amount: string; fees: string; p50: number | null; p95: number | null };
  buyers: { status: string; n: number }[];
  /** Gateway channel balances, shannons as decimal strings. ticksLeft: sharer ticks it can still pay. */
  liquidity: { ok: true; spendable: string; receivable: string; channels: number; ticksLeft: number } | { ok: false; error: string };
  buyerBalances: string;
}

export type HypothesisStatus = "pass" | "fail" | "pending";
export interface PilotHypothesis { id: string; title: string; passIf: string; status: HypothesisStatus; value: string; detail: string; sample: number }
export interface PilotSharer {
  pubkey: string; country: string; cohort: string; client: string | null; score: number; onlineHours: number; sessions: number; drops: number;
  streams: number; streamsFailed: number; paid: number; payFailed: number; online: boolean;
}
export interface PilotReport {
  generatedAt: number;
  window: { from: number; to: number };
  hypotheses: PilotHypothesis[];
  network: {
    online: number; onlineByCountry: Record<string, number>; sharersEver: number; team: number; countriesEver: number; networksEver: number;
    countries: { country: string; sharers: number; networks: number; online: number }[];
    paymentsWeek: number; paidWeekShannons: string; mibWeek: number; p50Ms24h: number | null; manualChannelActions: number;
    failover: { fetches: number; failovers: number; recovered: number };
  };
  hourly: { hour: number; paid: number; failed: number; amount: string }[];
  leaderboard: PilotSharer[];
  feedback: { count: number; avgRating: number | null; byRole: Record<string, number>; quotes: { role: string; rating: number; text: string; country: string | null; createdAt: number }[] };
}
export interface FeedbackInput { role: "sharer" | "buyer" | "visitor"; rating: number; text: string; country?: string; quoteOk: boolean }

/** Public raw pilot data (CSV). */
export const exportUrl = (file: "payouts" | "sessions" | "localview", days = 7) => `${GATEWAY}/api/network/export/${file}.csv?days=${days}`;
/** The browser sharer, built for this site's gateway (served by the website). */
export const EXTENSION_ZIP = "/downloads/perbyte-sharer-extension.zip";

export const gateway = {
  pilot: () => request<PilotReport>(GATEWAY, "GET", "/api/network/pilot"),
  feedback: (f: FeedbackInput) => request<{ ok: true; id: number }>(GATEWAY, "POST", "/api/feedback", { body: f }),
  /** The gateway answers 503 (with the same body) while its Fiber node is down: still a usable answer. */
  health: async (): Promise<Health> => {
    let res: Response;
    try {
      res = await fetch(`${GATEWAY}/health`);
    } catch {
      throw new ApiError(0, "unreachable", "Cannot reach the PerByte gateway.");
    }
    const body = (await res.json().catch(() => null)) as Health | null;
    if ((res.ok || res.status === 503) && body?.terms) return body;
    throw new ApiError(res.status, "error", `Request failed (${res.status}).`);
  },
  network: () => request<NetworkStats>(GATEWAY, "GET", "/api/network"),
  signup: (b: BuyerSignup) => request<{ id: string; status: string }>(GATEWAY, "POST", "/api/buyers", { body: b }),
  me: (key: string) => request<BuyerMe>(GATEWAY, "GET", "/api/buyer/me", { token: key }),
  streams: (key: string) => request<StreamRow[]>(GATEWAY, "GET", "/api/buyer/streams", { token: key }),
  ledger: (key: string) => request<LedgerRow[]>(GATEWAY, "GET", "/api/buyer/ledger", { token: key }),
  topups: (key: string) => request<Topup[]>(GATEWAY, "GET", "/api/buyer/topups", { token: key }),
  rotateKey: (key: string) => request<{ apiKey: string; prefix: string }>(GATEWAY, "POST", "/api/buyer/keys/rotate", { token: key }),
  createTopup: (key: string, amount: bigint) => request<Topup>(GATEWAY, "POST", "/api/buyer/topups", { token: key, body: { amount: amount.toString() } }),
  topup: (key: string, hash: string) => request<Topup>(GATEWAY, "GET", `/api/buyer/topups/${hash}`, { token: key }),
  live: {
    summary: () => request<LiveSummary>(GATEWAY, "GET", "/api/live"),
    receipts: (q: string) => request<{ receipts: LiveReceipt[]; next: string | null }>(GATEWAY, "GET", `/api/live/receipts?${q}`),
    proof: (hash: string) => request<LiveProof>(GATEWAY, "GET", `/api/live/proof/${hash}`),
  },
  localview: {
    countries: () => request<{ countries: LocalViewCountry[]; pricePerMiB: string; maxBytes: number; buyerWallet?: BuyerWalletConfig }>(GATEWAY, "GET", "/api/localview/countries"),
    recent: () => request<{ fetches: LocalViewShowcase[] }>(GATEWAY, "GET", "/api/localview/recent"),
    usage: () => request<{ fetches: number; bytes: number; limits: { fetches: number; bytes: number } }>(GATEWAY, "GET", "/api/localview/usage"),
    fetch: (url: string, country: string, key?: string | null) => request<LocalViewResult>(GATEWAY, "POST", "/api/localview/fetch", { body: { url, country }, token: key ?? null }),
    order: (url: string, countries: string[]) => request<LocalViewOrderCreated>(GATEWAY, "POST", "/api/localview/order", { body: { url, countries } }),
    runOrder: (orderId: string) => request<LocalViewOrderRun>(GATEWAY, "POST", `/api/localview/order/${orderId}/run`),
  },
  admin: {
    buyers: (token: string | null, status?: string) => request<AdminBuyer[]>(GATEWAY, "GET", `/api/admin/buyers${status ? `?status=${status}` : ""}`, { token }),
    review: (token: string | null, id: string, status: "approved" | "rejected" | "suspended", note?: string) =>
      request<{ id: string; status: string; apiKey: string | null }>(GATEWAY, "POST", `/api/admin/buyers/${id}/review`, { token, body: { status, note } }),
    overview: (token: string | null) => request<AdminOverview>(GATEWAY, "GET", "/api/admin/overview", { token }),
  },
};

// ── Agent types ────────────────────────────────────────────────────────────
export interface SharingSettings {
  dailyCapBytes: number;
  allowedHours: number[];
  timezone: string;
  blockedCategories: string[];
  maxStreams: number;
}

export interface AgentStatus {
  enabled: boolean;
  pubkey: string;
  country: string;
  gateway: { url: string; state: "idle" | "connecting" | "connected" | "rejected" | "backoff"; error: string | null };
  session: {
    sessionId: string;
    connectedAt: number;
    terms: PaymentTerms;
    paused: boolean;
    pauseReason: string | null;
    activeStreams: number;
    bytesServed: number;
    ticksIssued: number;
    ticksPaid: number;
    allowanceBytes: number;
    lastPaymentMs: number | null;
  } | null;
  settings: SharingSettings;
  usage: { today: number; cap: number };
  earnings: { todayShannons: string; todayTicks: number; totalShannons: string; totalTicks: number };
}

export interface ActivityRow {
  id: number;
  host: string;
  port: number;
  category: string;
  buyer_ref: string;
  opened_at: number;
  closed_at: number | null;
  bytes: number;
  outcome: string | null;
}

export interface EarningRow {
  payment_hash: string;
  seq: number;
  amount: string;
  status: "open" | "paid" | "expired";
  created_at: number;
  paid_at: number | null;
}

export interface AgentWallet {
  ok: boolean;
  pubkey: string;
  channels: { id: string; peer: string; local: string; remote: string }[];
  spendable: string;
  receivable: string;
}

export const agent = {
  status: () => request<AgentStatus>(AGENT, "GET", "/api/status"),
  setEnabled: (enabled: boolean) => request<AgentStatus>(AGENT, "PUT", "/api/enabled", { body: { enabled } }),
  saveSettings: (s: Partial<SharingSettings>) => request<AgentStatus>(AGENT, "PUT", "/api/settings", { body: s }),
  activity: (limit = 100) => request<ActivityRow[]>(AGENT, "GET", `/api/activity?limit=${limit}`),
  earnings: (limit = 50) => request<EarningRow[]>(AGENT, "GET", `/api/earnings?limit=${limit}`),
  wallet: () => request<AgentWallet>(AGENT, "GET", "/api/wallet"),
  eventsUrl: `${AGENT}/api/events`,
};

// ── Public ledger (/live) ────────────────────────────────────────────────────
export interface LiveReceipt {
  paymentHash: string; preimage: string; amount: string; fee: string; sharer: string;
  country: string | null; seq: number; latencyMs: number | null; settledAt: number;
}
export interface LiveAnchor { day: number; upTo: number; count: number; total: string; root: string; txHash: string | null; status: string; createdAt: number }
export interface LiveRules { nodeId: string; dailyCapMiB: number; allowedHours: number[]; utcOffsetMin: number; blockedCategories: string[] }
export interface LiveSummary {
  hashAlgorithm: string;
  explorer: string;
  totals: { receipts: number; amount: string; fees: string; sharers: number; awaitingPreimage: number; first: number | null; last: number | null };
  receipts: LiveReceipt[];
  anchors: LiveAnchor[];
  anchoring: { enabled: boolean; everyMinutes: number };
  streams: { streams: number; underRulebook: number };
  sharers: { sharer: string; country: string; client: string; lockArgs: string | null; rulebook: { outPoint: string; rules: LiveRules } | null }[];
}
export interface LiveProof {
  receipt: { paymentHash: string; preimage: string; amount: string; sharer: string; settledAt: number };
  day: number; index: number; proof: { hash: string; side: "left" | "right" }[]; root: string; anchor: LiveAnchor | null;
}
