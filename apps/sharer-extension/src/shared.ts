// Types and message shapes shared by the service worker, the offscreen runtime and the popup.
import type { Category, LiquidityState, PauseReason } from "@perbyte/protocol";

declare const __GATEWAY_URL__: string;
declare const __CKB_RPC__: string;
export const DEFAULT_GATEWAY_URL: string = typeof __GATEWAY_URL__ === "string" ? __GATEWAY_URL__ : "http://127.0.0.1:8080";
export const DEFAULT_CKB_RPC: string = typeof __CKB_RPC__ === "string" ? __CKB_RPC__ : "https://testnet.ckbapp.dev/";
export const EXPLORER = "https://testnet.explorer.nervos.org";
export const VERSION = "0.1.0";

export interface Settings {
  enabled: boolean;
  /** Country the sharer says it is in; the gateway checks the real exit and routes by that. */
  country: string;
  dailyCapMiB: number;
  /** Local hours sharing is allowed; empty = any time. */
  allowedHours: number[];
  timezone: string;
  blockedCategories: Category[];
  maxStreams: number;
  gatewayUrl: string;
}

export const defaultSettings = (): Settings => ({
  enabled: false,
  country: guessCountry(),
  dailyCapMiB: 500,
  allowedHours: [],
  timezone: Intl.DateTimeFormat().resolvedOptions().timeZone || "UTC",
  blockedCategories: [],
  maxStreams: 4,
  gatewayUrl: DEFAULT_GATEWAY_URL,
});

function guessCountry(): string {
  const region = (navigator.language || "en-US").split("-")[1];
  return region && /^[A-Za-z]{2}$/.test(region) ? region.toUpperCase() : "US";
}

export interface Job {
  id: number;
  host: string;
  category: Category;
  startedAt: number;
  bytes: number;
  outcome: string | null;
}

export type Phase = "booting" | "node_starting" | "node_ready" | "registering" | "connecting" | "connected" | "backoff" | "rejected" | "error" | "off";

export interface Status {
  phase: Phase;
  detail: string | null;
  settings: Settings;
  pubkey: string | null;
  address: string | null;
  onchainCkb: string | null;
  hub: { connected: boolean; addr: string | null };
  liquidity: { state: LiquidityState | null; detail: string | null; sponsorTx: string | null; fundingTx: string | null };
  channel: { state: string; localShannons: string; remoteShannons: string; channelId: string } | null;
  paused: boolean;
  pauseReason: PauseReason | null;
  session: { id: string; pricePerTickShannons: string; tickBytes: number } | null;
  ticksPaid: number;
  earnedShannons: string;
  bytesServedSession: number;
  todayBytes: number;
  totalBytes: number;
  lastPaymentMs: number | null;
  jobs: Job[];
  /** The sharer's rules as a CKB cell the gateway must obey (see rulebook.ts in the protocol). */
  rulebook: { state: "waiting" | "publishing" | "published" | "needs_ckb" | "error"; outPoint: string | null; txHash: string | null; detail: string | null };
  log: string[];
}

/** popup/SW → offscreen requests. */
export type Request =
  | { target: "offscreen"; type: "status" }
  | { target: "offscreen"; type: "settings"; patch: Partial<Settings> }
  | { target: "offscreen"; type: "cashout"; address: string }
  | { target: "offscreen"; type: "export_keys" };
