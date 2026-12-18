// Standalone browser Fiber buyer wallet bundle (compiled via esbuild to public/wallet/wallet.js).
// Runs @nervosnetwork/fiber-js in the browser tab using an isolated IndexedDB prefix (/perbyte-buyer),
// funds a random testnet keypair via POST /api/wallet/fund, opens a private channel to the PerByte hub,
// and pays LocalView per-MiB hold invoices via hub trampoline routing (with hop-hint fallback).
import { Fiber } from "@nervosnetwork/fiber-js";
import { ccc } from "@ckb-ccc/core";

declare const __CKB_RPC__: string;

export const DEFAULT_CKB_RPC = typeof __CKB_RPC__ === "string" ? __CKB_RPC__ : "https://testnet.ckbapp.dev/";
const STORAGE_KEY = "perbyte.buyerWallet.v1";
const DB_PREFIX = "/perbyte-buyer";
const SHANNONS_PER_CKB = 100_000_000n;

const hexToBytes = (h: string) => Uint8Array.from(h.replace(/^0x/, "").match(/../g)!.map((b) => parseInt(b, 16)));
const bytesToHex = (b: Uint8Array) => Array.from(b, (x) => x.toString(16).padStart(2, "0")).join("");
const randomKey = () => bytesToHex(crypto.getRandomValues(new Uint8Array(32)));
const toHex = (n: bigint | number) => `0x${BigInt(n).toString(16)}` as `0x${string}`;
const sleep = (ms: number) => new Promise<void>((r) => setTimeout(r, ms));
const cleanPubkey = (p: string) => p.replace(/^0x/, "").toLowerCase();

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

interface StoredKeys {
  fiberKey: string;
  ckbKey: string;
}

interface LockScript {
  code_hash: string;
  hash_type: "type" | "data" | "data1" | "data2";
  args: string;
}

interface ChannelView {
  channel_id: string;
  pubkey: string;
  state: { state_name: string };
  local_balance: string;
  remote_balance: string;
}

export function isIsolated(): boolean {
  return typeof self !== "undefined" && Boolean(self.crossOriginIsolated) && typeof SharedArrayBuffer !== "undefined";
}

function loadOrCreateKeys(): StoredKeys {
  try {
    const raw = localStorage.getItem(STORAGE_KEY);
    if (raw) {
      const parsed = JSON.parse(raw) as Partial<StoredKeys>;
      if (parsed.fiberKey && /^[0-9a-f]{64}$/i.test(parsed.fiberKey) && parsed.ckbKey && /^[0-9a-f]{64}$/i.test(parsed.ckbKey)) {
        return { fiberKey: parsed.fiberKey.toLowerCase(), ckbKey: parsed.ckbKey.toLowerCase() };
      }
    }
  } catch {
    // ignore corrupted storage and regenerate
  }
  const fresh: StoredKeys = { fiberKey: randomKey(), ckbKey: randomKey() };
  try {
    localStorage.setItem(STORAGE_KEY, JSON.stringify(fresh));
  } catch {
    // private mode fallback: keys stay in memory for this tab
  }
  return fresh;
}

export class BuyerWalletController {
  private readonly fiber = new Fiber();
  private readonly client: ccc.Client;
  private readonly ckbRpc: string;
  private readonly keys: StoredKeys;
  private readonly listeners = new Set<(s: WalletSnapshot) => void>();
  private lock: LockScript | null = null;
  private started = false;
  private bootPromise: Promise<WalletSnapshot> | null = null;
  private pollTimer: ReturnType<typeof setInterval> | null = null;
  private state: WalletSnapshot = {
    phase: "idle",
    detail: null,
    error: null,
    pubkey: null,
    address: null,
    onchainShannons: null,
    channelLocalShannons: null,
    channelRemoteShannons: null,
    channelId: null,
    channelState: null,
    fundingTx: null,
    hubConnected: false,
  };

  constructor(private readonly opts: BuyerWalletOptions) {
    this.ckbRpc = opts.ckbRpc || DEFAULT_CKB_RPC;
    this.client = new ccc.ClientPublicTestnet({ url: this.ckbRpc });
    this.keys = loadOrCreateKeys();
  }

  snapshot(): WalletSnapshot {
    return { ...this.state };
  }

  subscribe(fn: (s: WalletSnapshot) => void): () => void {
    this.listeners.add(fn);
    fn(this.snapshot());
    return () => {
      this.listeners.delete(fn);
    };
  }

  private set(patch: Partial<WalletSnapshot>) {
    this.state = { ...this.state, ...patch };
    const snap = this.snapshot();
    for (const fn of this.listeners) fn(snap);
  }

  exportBackup(): string {
    return JSON.stringify({
      network: "testnet",
      warning: "Testnet keys for your browser PerByte Fiber wallet. Anyone with these keys controls its testnet funds.",
      address: this.state.address,
      pubkey: this.state.pubkey,
      fiberKey: this.keys.fiberKey,
      ckbKey: this.keys.ckbKey,
    }, null, 2);
  }

  async start(): Promise<WalletSnapshot> {
    if (this.state.phase === "ready") return this.snapshot();
    if (this.bootPromise) return this.bootPromise;
    this.bootPromise = this.runSetup().finally(() => {
      this.bootPromise = null;
    });
    return this.bootPromise;
  }

  private async runSetup(): Promise<WalletSnapshot> {
    if (!isIsolated()) {
      this.set({
        phase: "error",
        error: "Browser cross-origin isolation (SharedArrayBuffer) is not active on this page. Open the site over HTTPS or localhost with COOP/COEP headers enabled.",
        detail: null,
      });
      return this.snapshot();
    }

    try {
      this.set({ phase: "starting", error: null, detail: "Starting testnet Fiber wallet in this tab…" });

      const signer = new ccc.SignerCkbPrivateKey(this.client, `0x${this.keys.ckbKey}`);
      const addr = await signer.getRecommendedAddressObj();
      this.lock = {
        code_hash: addr.script.codeHash,
        hash_type: addr.script.hashType as LockScript["hash_type"],
        args: addr.script.args,
      };
      this.set({ address: addr.toString() });

      if (!this.started) {
        const config = this.fiber.getDefaultConfig("testnet", this.ckbRpc);
        await this.fiber.start(config, hexToBytes(this.keys.fiberKey), hexToBytes(this.keys.ckbKey), undefined, "info", DB_PREFIX);
        this.started = true;
      }

      const info = await this.fiber.nodeInfo();
      this.set({ pubkey: cleanPubkey(String(info.pubkey)), detail: "Connecting to the PerByte hub…" });

      await this.ensureHubPeer();
      await this.syncBalancesAndChannel();

      // Already have a ready channel with outbound balance?
      if (this.state.channelState === "ChannelReady" && BigInt(this.state.channelLocalShannons ?? "0") > 0n) {
        this.startPolling();
        this.set({ phase: "ready", detail: "Ready to pay per MiB on testnet.", error: null });
        return this.snapshot();
      }

      // If no channel is pending yet, make sure we have enough on-chain testnet CKB to fund one.
      if (!this.state.channelId || this.state.channelState === "Closed" || this.state.channelState === "Stale") {
        await this.ensureFunded();
        await this.openChannelToHub();
      } else {
        this.set({ phase: "opening", detail: `Waiting for existing channel (${this.state.channelState}) to become ready…` });
      }

      await this.waitForChannelReady();
      await this.syncBalancesAndChannel();
      this.startPolling();
      this.set({ phase: "ready", detail: "Ready to pay per MiB on testnet.", error: null });
      return this.snapshot();
    } catch (err) {
      const message = err instanceof Error ? err.message : String(err);
      this.set({ phase: "error", error: message, detail: null });
      return this.snapshot();
    }
  }

  private async ensureHubPeer(): Promise<void> {
    const hubKey = cleanPubkey(this.opts.hubPubkey);
    const peers = ((await this.fiber.listPeers()) as unknown as { peers: { pubkey: string }[] }).peers;
    if (peers.some((p) => cleanPubkey(String(p.pubkey)) === hubKey)) {
      this.set({ hubConnected: true });
      return;
    }
    await this.fiber.connectPeer({ address: this.opts.hubWss } as never);
    // Wait briefly for the handshake to complete.
    const deadline = Date.now() + 20_000;
    while (Date.now() < deadline) {
      const nowPeers = ((await this.fiber.listPeers()) as unknown as { peers: { pubkey: string }[] }).peers;
      if (nowPeers.some((p) => cleanPubkey(String(p.pubkey)) === hubKey)) {
        this.set({ hubConnected: true });
        return;
      }
      await sleep(500);
    }
    throw new Error("Could not connect to the PerByte Fiber hub over WebSocket.");
  }

  private async onchainShannons(): Promise<bigint> {
    if (!this.lock) return 0n;
    return this.client.getBalance([{ codeHash: this.lock.code_hash, hashType: this.lock.hash_type, args: this.lock.args }]);
  }

  private async ensureFunded(): Promise<void> {
    const needed = BigInt(this.opts.channelCkb + 65) * SHANNONS_PER_CKB;
    let bal = await this.onchainShannons().catch(() => 0n);
    this.set({ onchainShannons: bal.toString() });
    if (bal >= needed) return;

    this.set({ phase: "funding", detail: "Funding your testnet wallet from the PerByte sponsor…" });
    const res = await fetch(`${this.opts.apiBase}/api/wallet/fund`, {
      method: "POST",
      headers: { "Content-Type": "application/json" },
      body: JSON.stringify({ lock: this.lock }),
    });
    const body = await res.json().catch(() => ({})) as { txHash?: string; error?: string; message?: string };
    if (res.ok && body.txHash) {
      this.set({ fundingTx: body.txHash, detail: "Testnet CKB sent; waiting for on-chain confirmation (~20–40 s)…" });
    } else if (res.status === 429 && body.error === "visitor_limit") {
      this.set({ detail: "Already funded today — checking testnet balance…" });
    } else {
      throw new Error(body.message || body.error || `Wallet funding failed (${res.status}).`);
    }

    const deadline = Date.now() + 180_000;
    while (Date.now() < deadline) {
      bal = await this.onchainShannons().catch(() => 0n);
      this.set({ onchainShannons: bal.toString() });
      if (bal >= needed) {
        // Give fiber-js's cell indexer a few seconds to pick up the freshly committed cell.
        this.set({ detail: "Testnet CKB confirmed; syncing wallet cells…" });
        await sleep(5_000);
        return;
      }
      await sleep(3_000);
    }
    throw new Error(`Timed out waiting for testnet CKB at ${this.state.address}. You can also send testnet CKB from faucet.nervos.org.`);
  }

  private async openChannelToHub(): Promise<void> {
    await this.ensureHubPeer();
    this.set({ phase: "opening", detail: `Opening a ${this.opts.channelCkb} CKB testnet channel to the PerByte hub (~1–2 min)…` });
    const fundingAmount = BigInt(this.opts.channelCkb) * SHANNONS_PER_CKB;
    const { temporary_channel_id } = await this.fiber.openChannel({
      pubkey: this.opts.hubPubkey,
      funding_amount: toHex(fundingAmount),
      public: false,
    });
    this.set({ channelId: temporary_channel_id, channelState: "NegotiatingFunding" });

    // Most hubs auto-accept inbound channels of this size. If the channel is still negotiating
    // after a short pause, ask the gateway to accept it through the hub RPC.
    await sleep(2_500);
    const chans = await this.hubChannels();
    const cur = chans.find((c) => c.channel_id === temporary_channel_id) ?? chans[0];
    if (!cur || cur.state.state_name === "NegotiatingFunding") {
      try {
        await fetch(`${this.opts.apiBase}/api/wallet/accept`, {
          method: "POST",
          headers: { "Content-Type": "application/json" },
          body: JSON.stringify({ temporaryChannelId: temporary_channel_id }),
        });
      } catch {
        // Ignore if the hub already auto-accepted concurrently.
      }
    }
  }

  private async waitForChannelReady(): Promise<void> {
    const deadline = Date.now() + 5 * 60_000;
    while (Date.now() < deadline) {
      const chans = await this.hubChannels();
      const ready = chans.find((c) => c.state.state_name === "ChannelReady");
      if (ready) {
        this.set({
          channelId: ready.channel_id,
          channelState: ready.state.state_name,
          channelLocalShannons: BigInt(ready.local_balance).toString(),
          channelRemoteShannons: BigInt(ready.remote_balance).toString(),
        });
        return;
      }
      const pending = chans.find((c) => c.state.state_name !== "Closed" && c.state.state_name !== "Stale");
      if (pending) {
        this.set({
          phase: "opening",
          channelId: pending.channel_id,
          channelState: pending.state.state_name,
          detail: `Opening testnet channel (${pending.state.state_name})… usually takes 1–2 min.`,
        });
      }
      await sleep(3_000);
    }
    throw new Error("Timed out waiting for the testnet Fiber channel to become ready.");
  }

  private async hubChannels(): Promise<ChannelView[]> {
    const res = (await this.fiber.listChannels({ pubkey: this.opts.hubPubkey } as never)) as unknown as { channels: ChannelView[] };
    return res.channels;
  }

  private async syncBalancesAndChannel(): Promise<void> {
    if (!this.started) return;
    try {
      const [bal, chans, peers] = await Promise.all([
        this.onchainShannons().catch(() => null),
        this.hubChannels().catch(() => [] as ChannelView[]),
        this.fiber.listPeers().catch(() => ({ peers: [] })) as Promise<{ peers: { pubkey: string }[] }>,
      ]);
      const best = chans.find((c) => c.state.state_name === "ChannelReady")
        ?? chans.find((c) => c.state.state_name !== "Closed" && c.state.state_name !== "Stale")
        ?? null;
      const hubKey = cleanPubkey(this.opts.hubPubkey);
      this.set({
        onchainShannons: bal === null ? this.state.onchainShannons : bal.toString(),
        hubConnected: peers.peers.some((p) => cleanPubkey(String(p.pubkey)) === hubKey),
        channelId: best?.channel_id ?? null,
        channelState: best?.state.state_name ?? null,
        channelLocalShannons: best ? BigInt(best.local_balance).toString() : null,
        channelRemoteShannons: best ? BigInt(best.remote_balance).toString() : null,
      });
    } catch {
      // node busy
    }
  }

  private startPolling() {
    if (this.pollTimer) return;
    this.pollTimer = setInterval(() => {
      void this.syncBalancesAndChannel();
    }, 8_000);
  }

  async refresh(): Promise<WalletSnapshot> {
    await this.syncBalancesAndChannel();
    return this.snapshot();
  }

  /**
   * Locks every hold invoice in an order. Uses hub trampoline routing so the browser tab needs no
   * gossip sync, falling back to gateway-supplied hop hints if trampoline routing is unavailable.
   * Held payments stay Inflight until the gateway settles or cancels them — that is expected.
   */
  async payHoldInvoices(
    invoices: WalletOrderInvoice[],
    opts: { hubPubkey: string; hopHints?: WalletHopHint[] },
  ): Promise<void> {
    if (!this.started || this.state.phase !== "ready") {
      throw new Error("Fiber wallet is not ready yet.");
    }
    await this.ensureHubPeer();

    for (const inv of invoices) {
      let sent = false;
      try {
        await this.fiber.sendPayment({
          invoice: inv.invoice,
          trampoline_hops: [opts.hubPubkey],
        });
        sent = true;
      } catch (err) {
        if (!opts.hopHints?.length) throw err;
        await this.fiber.sendPayment({
          invoice: inv.invoice,
          hop_hints: opts.hopHints as never,
        });
        sent = true;
      }
      if (!sent) throw new Error(`Could not send payment for MiB ${inv.seq}.`);

      // Wait until the payment leaves Created and enters Inflight (held) or Success.
      const deadline = Date.now() + 15_000;
      while (Date.now() < deadline) {
        const pay = await this.fiber.getPayment({ payment_hash: inv.paymentHash as `0x${string}` });
        if (pay.status === "Inflight" || pay.status === "Success") break;
        if (pay.status === "Failed") {
          throw new Error(pay.failed_error || `Hold payment for MiB ${inv.seq} failed.`);
        }
        await sleep(200);
      }
    }
  }

  async stop(): Promise<void> {
    if (this.pollTimer) {
      clearInterval(this.pollTimer);
      this.pollTimer = null;
    }
    if (this.started) {
      this.started = false;
      await this.fiber.stop().catch(() => {});
    }
  }
}

export function createWallet(opts: BuyerWalletOptions): BuyerWalletController {
  return new BuyerWalletController(opts);
}
