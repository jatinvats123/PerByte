// Lazy loader for the standalone browser Fiber wallet bundle (/wallet/wallet.js).
// Vite never imports @nervosnetwork/fiber-js directly; this script tag loads it on demand
// only when the visitor clicks "Pay with my own Fiber wallet (testnet)".

export type WalletPhase = "idle" | "starting" | "funding" | "opening" | "ready" | "error";

export interface WalletSnapshot {
  phase: WalletPhase;
  detail: string | null;
  error: string | null;
  pubkey: string | null;
  address: string | null;
  onchainShannons: string | null;
  channelLocalShannons: string | null;
  channelRemoteShannons: string | null;
  channelId: string | null;
  channelState: string | null;
  fundingTx: string | null;
  hubConnected: boolean;
}

export interface BuyerWalletOptions {
  apiBase: string;
  hubWss: string;
  hubPubkey: string;
  channelCkb: number;
  ckbRpc?: string;
}

export interface WalletOrderInvoice {
  country: string;
  seq: number;
  invoice: string;
  paymentHash: string;
  amount: string;
}

export interface WalletHopHint {
  pubkey: string;
  channel_outpoint: string;
  fee_rate: string;
  tlc_expiry_delta: string;
}

export interface BuyerWalletController {
  snapshot(): WalletSnapshot;
  subscribe(fn: (s: WalletSnapshot) => void): () => void;
  start(): Promise<WalletSnapshot>;
  refresh(): Promise<WalletSnapshot>;
  payHoldInvoices(
    invoices: WalletOrderInvoice[],
    opts: { hubPubkey: string; hopHints?: WalletHopHint[] },
  ): Promise<void>;
  exportBackup(): string;
  stop(): Promise<void>;
}

export interface BuyerWalletGlobal {
  isIsolated(): boolean;
  createWallet(opts: BuyerWalletOptions): BuyerWalletController;
}

declare global {
  interface Window {
    PerByteBuyerWallet?: BuyerWalletGlobal;
  }
}

let loading: Promise<BuyerWalletGlobal> | null = null;

/** Lazy-loads /wallet/wallet.js once and resolves with the global wallet API. */
export function loadBuyerWalletBundle(): Promise<BuyerWalletGlobal> {
  if (window.PerByteBuyerWallet) return Promise.resolve(window.PerByteBuyerWallet);
  if (loading) return loading;
  loading = new Promise<BuyerWalletGlobal>((resolve, reject) => {
    const existing = document.querySelector<HTMLScriptElement>('script[data-perbyte-wallet="1"]');
    if (existing && window.PerByteBuyerWallet) {
      resolve(window.PerByteBuyerWallet);
      return;
    }
    const script = document.createElement("script");
    script.src = "/wallet/wallet.js";
    script.async = true;
    script.dataset.perbyteWallet = "1";
    script.onload = () => {
      if (window.PerByteBuyerWallet) resolve(window.PerByteBuyerWallet);
      else reject(new Error("Wallet bundle loaded but did not register PerByteBuyerWallet."));
    };
    script.onerror = () => {
      loading = null;
      reject(new Error("Could not load /wallet/wallet.js."));
    };
    document.head.appendChild(script);
  });
  return loading;
}
