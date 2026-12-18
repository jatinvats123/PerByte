// Non-custodial LocalView orders paid per MiB from a buyer's own browser Fiber wallet using hold
// invoices (fnn v0.10.1 new_invoice with payment_hash and no payment_preimage).
//
// Flow:
//   1. POST /api/localview/order {url, countries} → creates N = ceil(maxBytes / 1 MiB) hold
//      invoices per country on the gateway's Fiber node (short 2 min expiry).
//   2. Buyer pays all invoices from their browser Fiber wallet (payments stay Inflight while held).
//   3. POST /api/localview/order/:id/run → verifies every invoice is Received, runs LocalView.fetch
//      in "wallet" mode, settles the first min(N, ceil(bytes / 1 MiB)) invoices with their
//      preimages, and cancels the rest so the buyer is refunded immediately.
//   4. A background sweeper cancels every invoice of an unrun order after sweepAfterMs (60 s) so
//      no HTLC is ever held longer than needed.
import crypto from "node:crypto";
import type { Currency, FiberClient, Hash256, HopHint } from "@perbyte/fiber";
import { toHex } from "@perbyte/fiber";
import { MIB, checkFetchUrl, type LockScript } from "@perbyte/protocol";
import { newId, type OrderTickRow, type Repo } from "./repo.ts";
import type { TunnelServer } from "./tunnel/server.ts";
import type { LocalView, LocalViewResult } from "./localview.ts";
import type { HubNode, Sponsor } from "./liquidity.ts";
import { outpointHex } from "./liquidity.ts";
import type { Logger } from "./log.ts";

export type OrderNode = Pick<FiberClient, "nodeInfo" | "listChannels" | "newInvoice" | "getInvoice" | "settleInvoice" | "cancelInvoice">;
export type AcceptCapableHub = HubNode & Partial<Pick<FiberClient, "acceptChannel">>;

export interface OrderDeskOptions {
  buyerPricePerMiB: bigint;
  maxBytes: number;
  currency: Currency;
  ordersPerHour: number;
  sweepAfterMs: number;
  invoiceExpiryS?: number;
  sweepIntervalMs?: number;
  fundShannons: bigint;
  fundDailyCap: number;
}

export class OrderError extends Error {
  constructor(readonly code: string, message: string, readonly status: 400 | 403 | 404 | 409 | 429 | 502 | 503 = 400) {
    super(message);
  }
}

export interface OrderInvoiceOut {
  country: string;
  seq: number;
  invoice: string;
  paymentHash: string;
  amount: string;
}

export interface OrderCreated {
  orderId: string;
  url: string;
  countries: string[];
  maxBytes: number;
  invoices: OrderInvoiceOut[];
  expiresAt: number;
  hopHints: HopHint[];
}

export interface OrderTickOutcome {
  country: string;
  seq: number;
  paymentHash: string;
  amount: string;
  status: "settled" | "refunded";
  preimage?: string;
}

export interface OrderRunCountryResult {
  country: string;
  ok: boolean;
  result?: LocalViewResult;
  error?: string;
}

export interface OrderRunResponse {
  orderId: string;
  results: OrderRunCountryResult[];
  ticks: OrderTickOutcome[];
  // When a single country succeeded, also include the LocalViewResult fields at top level.
  id?: string;
  url?: string;
  finalUrl?: string;
  country?: string;
  status?: number;
  contentType?: string;
  headers?: Record<string, string>;
  preview?: LocalViewResult["preview"];
  truncated?: boolean;
  bytes?: number;
  timing?: LocalViewResult["timing"];
  exit?: LocalViewResult["exit"];
  sharer?: string;
  facts?: LocalViewResult["facts"];
  billing?: LocalViewResult["billing"];
  payments?: LocalViewResult["payments"];
  complete?: boolean;
  legs?: LocalViewResult["legs"];
}

export class OrderDesk {
  private sweepTimer: NodeJS.Timeout | null = null;
  private sweeping = false;
  private cachedHubPubkey: string | null = null;

  constructor(
    private readonly node: OrderNode,
    private readonly repo: Repo,
    private readonly tunnels: TunnelServer,
    private readonly localview: LocalView,
    private readonly log: Logger,
    private readonly opts: OrderDeskOptions,
    private readonly hub: AcceptCapableHub | null = null,
    private readonly sponsor: Sponsor | null = null,
  ) {}

  start() {
    const interval = this.opts.sweepIntervalMs ?? Math.min(10_000, Math.max(200, Math.floor(this.opts.sweepAfterMs / 4)));
    this.sweepTimer = setInterval(() => void this.sweep().catch((err) => this.log.warn({ err: (err as Error).message }, "order sweep failed")), interval);
    this.sweepTimer.unref();
  }

  stop() {
    if (this.sweepTimer) clearInterval(this.sweepTimer);
    this.sweepTimer = null;
  }

  async hubPubkey(): Promise<string | null> {
    if (this.cachedHubPubkey) return this.cachedHubPubkey;
    if (!this.hub) return null;
    try {
      this.cachedHubPubkey = (await this.hub.nodeInfo()).pubkey;
      return this.cachedHubPubkey;
    } catch {
      return null;
    }
  }

  /** Optional hop hint for the hub→gateway channel (fallback if a client needs hop hints instead of trampoline). */
  private async gatewayHopHints(): Promise<HopHint[]> {
    const hubKey = await this.hubPubkey();
    if (!hubKey) return [];
    try {
      const chans = await this.node.listChannels({ pubkey: hubKey });
      const ready = chans.find((c) => c.state.state_name === "ChannelReady" && c.channel_outpoint);
      const outpoint = ready ? outpointHex(ready.channel_outpoint) : null;
      if (!ready || !outpoint) return [];
      return [{ pubkey: hubKey, channel_outpoint: outpoint, fee_rate: ready.tlc_fee_proportional_millionths, tlc_expiry_delta: ready.tlc_expiry_delta }];
    } catch {
      return [];
    }
  }

  /** Creates a hold-invoice order: ceil(maxBytes / 1 MiB) hold invoices per requested country. */
  async create(req: { url: string; countries: string[]; visitor: string }): Promise<OrderCreated> {
    const checked = checkFetchUrl(req.url);
    if (!checked.ok) throw new OrderError("bad_url", checked.reason, 400);
    if (!this.localview.isSandboxHost(checked.host)) {
      throw new OrderError("host_not_in_sandbox", `Wallet LocalView is limited to the sandbox host list. ${checked.host} requires a verified buyer account.`, 403);
    }

    const countries = [...new Set(req.countries.map((c) => c.toUpperCase()))];
    if (countries.length === 0 || countries.length > 2) {
      throw new OrderError("bad_countries", "Choose 1 or 2 countries.", 400);
    }
    for (const c of countries) {
      if (!this.tunnels.pick("market_research", c, "fetch")) {
        throw new OrderError("no_sharer", `No home connection in ${c} is sharing right now.`, 503);
      }
    }

    const now = Date.now();
    if (this.repo.ordersCountSince(req.visitor, now - 3_600_000) >= this.opts.ordersPerHour) {
      throw new OrderError("rate_limited", "Too many LocalView orders in the last hour. Try again shortly.", 429);
    }

    const ticksPerCountry = Math.max(1, Math.ceil(this.opts.maxBytes / MIB));
    const expiryS = this.opts.invoiceExpiryS ?? 120;
    const expiresAt = now + expiryS * 1000;
    const orderId = newId("ord");
    const url = checked.url.toString();

    const ticksToSave: { country: string; seq: number; paymentHash: string; preimage: string; invoice: string; amount: string }[] = [];
    const invoicesOut: OrderInvoiceOut[] = [];
    const amountHex = toHex(this.opts.buyerPricePerMiB);
    const amountStr = this.opts.buyerPricePerMiB.toString();

    try {
      for (const country of countries) {
        for (let seq = 1; seq <= ticksPerCountry; seq++) {
          const preimageBuf = crypto.randomBytes(32);
          const preimage = `0x${preimageBuf.toString("hex")}` as Hash256;
          const paymentHash = `0x${crypto.createHash("sha256").update(preimageBuf).digest("hex")}` as Hash256;
          // Hold invoice on fnn v0.10.1: pass payment_hash and omit payment_preimage.
          const inv = await this.node.newInvoice({
            amount: amountHex,
            currency: this.opts.currency,
            payment_hash: paymentHash,
            expiry: toHex(expiryS),
            hash_algorithm: "sha256",
            allow_trampoline_routing: true,
            description: `PerByte LocalView ${country} MiB ${seq}/${ticksPerCountry} (${orderId})`,
          });
          ticksToSave.push({ country, seq, paymentHash, preimage, invoice: inv.invoice_address, amount: amountStr });
          invoicesOut.push({ country, seq, invoice: inv.invoice_address, paymentHash, amount: amountStr });
        }
      }
    } catch (err) {
      // Best-effort cleanup of any invoices created before the error.
      await Promise.allSettled(ticksToSave.map((t) => this.node.cancelInvoice(t.paymentHash as Hash256)));
      throw new OrderError("invoice_failed", `Could not create hold invoices: ${(err as Error).message}`, 502);
    }

    this.repo.createOrder({ id: orderId, visitor: req.visitor, url, countries, maxBytes: this.opts.maxBytes, createdAt: now, expiresAt, ticks: ticksToSave });
    const hopHints = await this.gatewayHopHints();
    this.log.info({ orderId, countries, ticks: invoicesOut.length }, "localview hold-invoice order created");
    return { orderId, url, countries, maxBytes: this.opts.maxBytes, invoices: invoicesOut, expiresAt, hopHints };
  }

  /**
   * Verifies every hold invoice is Received, fetches each country via LocalView in "wallet" mode,
   * settles only the MiB actually delivered, and cancels the rest for instant refund.
   */
  async run(orderId: string, visitor: string): Promise<OrderRunResponse> {
    const order = this.repo.getOrder(orderId);
    if (!order) throw new OrderError("not_found", "Order not found.", 404);
    if (order.visitor !== visitor) throw new OrderError("forbidden", "This order belongs to another browser session.", 403);
    if (order.status !== "open") throw new OrderError("order_not_open", `Order is already ${order.status}.`, 409);
    if (Date.now() > order.expires_at) {
      await this.expireOrder(order.id);
      throw new OrderError("order_expired", "Order expired before it ran; held invoices were refunded.", 409);
    }

    if (!this.repo.claimOrder(order.id, "running")) {
      throw new OrderError("order_not_open", "Order is already running or finished.", 409);
    }

    const ticks = this.repo.orderTicks(order.id);
    // Check every invoice is Received before relaying any traffic.
    const notReceived: { paymentHash: string; status: string }[] = [];
    for (const t of ticks) {
      try {
        const inv = await this.node.getInvoice(t.payment_hash as Hash256);
        if (inv.status !== "Received") notReceived.push({ paymentHash: t.payment_hash, status: inv.status });
      } catch (err) {
        notReceived.push({ paymentHash: t.payment_hash, status: `error: ${(err as Error).message}` });
      }
    }
    if (notReceived.length > 0) {
      this.repo.reopenOrder(order.id);
      throw new OrderError(
        "invoices_not_received",
        `${notReceived.length} of ${ticks.length} hold invoices are not locked yet (${notReceived[0]!.status}).`,
        409,
      );
    }
    for (const t of ticks) this.repo.setOrderTickStatus(t.payment_hash, "received");

    const byCountry = new Map<string, OrderTickRow[]>();
    for (const t of ticks) {
      const list = byCountry.get(t.country) ?? [];
      list.push(t);
      byCountry.set(t.country, list);
    }

    const results: OrderRunCountryResult[] = [];
    const tickOutcomes: OrderTickOutcome[] = [];

    await Promise.all(order.countries.map(async (country) => {
      const countryTicks = (byCountry.get(country) ?? []).sort((a, b) => a.seq - b.seq);
      let result: LocalViewResult | null = null;
      let fetchError: string | null = null;
      try {
        result = await this.localview.fetch({ url: order.url, country, buyer: null, visitor, mode: "wallet" });
      } catch (err) {
        fetchError = err instanceof Error ? err.message : "fetch failed";
      }

      const deliveredTicks = result && result.complete
        ? Math.min(countryTicks.length, Math.max(0, Math.ceil(result.bytes / MIB)))
        : 0;

      for (let i = 0; i < countryTicks.length; i++) {
        const t = countryTicks[i]!;
        if (i < deliveredTicks) {
          try {
            await this.node.settleInvoice(t.payment_hash as Hash256, t.preimage as Hash256);
            this.repo.setOrderTickStatus(t.payment_hash, "settled");
            tickOutcomes.push({ country, seq: t.seq, paymentHash: t.payment_hash, amount: t.amount, status: "settled", preimage: t.preimage });
          } catch (err) {
            this.log.error({ err: (err as Error).message, orderId, paymentHash: t.payment_hash }, "settle_invoice failed; cancelling");
            await this.safeCancel(t.payment_hash);
            tickOutcomes.push({ country, seq: t.seq, paymentHash: t.payment_hash, amount: t.amount, status: "refunded" });
          }
        } else {
          await this.safeCancel(t.payment_hash);
          tickOutcomes.push({ country, seq: t.seq, paymentHash: t.payment_hash, amount: t.amount, status: "refunded" });
        }
      }

      if (result && result.complete) {
        results.push({ country, ok: true, result });
      } else {
        results.push({ country, ok: false, error: fetchError ?? "page download did not complete; all locked MiB refunded" });
      }
    }));

    tickOutcomes.sort((a, b) => a.country.localeCompare(b.country) || a.seq - b.seq);
    const anyOk = results.some((r) => r.ok);
    this.repo.finishOrder(order.id, anyOk ? "completed" : "failed");
    this.log.info(
      { orderId, settled: tickOutcomes.filter((t) => t.status === "settled").length, refunded: tickOutcomes.filter((t) => t.status === "refunded").length },
      "localview hold-invoice order finished",
    );

    const single = results.length === 1 && results[0]!.ok && results[0]!.result ? results[0]!.result : null;
    return {
      ...(single ?? {}),
      orderId: order.id,
      results,
      ticks: tickOutcomes,
    };
  }

  /** Cancels every open or Received invoice of orders that were not run within sweepAfterMs. */
  async sweep(now = Date.now()): Promise<number> {
    if (this.sweeping) return 0;
    this.sweeping = true;
    let swept = 0;
    try {
      const stale = this.repo.staleOpenOrders(now - this.opts.sweepAfterMs);
      for (const order of stale) {
        if (await this.expireOrder(order.id, now)) swept += 1;
      }
    } finally {
      this.sweeping = false;
    }
    return swept;
  }

  private async expireOrder(orderId: string, now = Date.now()): Promise<boolean> {
    if (!this.repo.claimOrder(orderId, "expired")) return false;
    const ticks = this.repo.orderTicks(orderId);
    for (const t of ticks) {
      await this.safeCancel(t.payment_hash, now);
    }
    this.repo.finishOrder(orderId, "expired", now);
    this.log.info({ orderId, cancelled: ticks.length }, "swept unrun hold-invoice order");
    return true;
  }

  private async safeCancel(paymentHash: string, now = Date.now()) {
    try {
      await this.node.cancelInvoice(paymentHash as Hash256);
    } catch (err) {
      this.log.debug({ paymentHash, err: (err as Error).message }, "cancel_invoice returned error (may already be closed)");
    }
    this.repo.setOrderTickStatus(paymentHash, "refunded", now);
  }

  /** Sends testnet CKB from the sponsor wallet to fund a browser buyer wallet (1/visitor/day + global cap). */
  async fundWallet(lock: LockScript, visitor: string): Promise<{ txHash: string; amount: string }> {
    if (!this.sponsor || this.opts.fundShannons === 0n) {
      throw new OrderError("sponsorship_disabled", "Testnet funding wallet is not configured on this gateway.", 503);
    }
    const since = Date.now() - 86_400_000;
    if (this.repo.walletFundingsForVisitor(visitor, since) >= 1) {
      throw new OrderError("visitor_limit", "Your browser wallet was already funded in the last 24 hours.", 429);
    }
    if (this.repo.walletFundingsSince(since) >= this.opts.fundDailyCap) {
      throw new OrderError("daily_cap", "Daily testnet funding cap reached. Try again tomorrow or fund from faucet.nervos.org.", 429);
    }
    let id = -1;
    try {
      const txHash = await this.sponsor.send(lock, this.opts.fundShannons);
      id = this.repo.recordWalletFunding({ visitor, lockArgs: lock.args, amount: this.opts.fundShannons, txHash, status: "sent" });
      void this.sponsor.waitCommitted(txHash, 180_000).then(
        () => this.repo.updateWalletFunding(id, "committed"),
        (err: Error) => this.repo.updateWalletFunding(id, "failed", err.message.slice(0, 300)),
      );
      this.log.info({ txHash, amount: this.opts.fundShannons.toString() }, "funded browser buyer wallet (testnet)");
      return { txHash, amount: this.opts.fundShannons.toString() };
    } catch (err) {
      if (id >= 0) this.repo.updateWalletFunding(id, "failed", (err as Error).message.slice(0, 300));
      else this.repo.recordWalletFunding({ visitor, lockArgs: lock.args, amount: this.opts.fundShannons, txHash: null, status: "failed", error: (err as Error).message.slice(0, 300) });
      throw new OrderError("fund_failed", `Could not fund testnet wallet: ${(err as Error).message}`, 502);
    }
  }

  /** Accepts an inbound channel on the hub if the hub does not auto-accept channels of that size. */
  async acceptInboundChannel(temporaryChannelId: Hash256, fundingAmountHex?: string): Promise<{ channelId: string }> {
    if (!this.hub?.acceptChannel) {
      throw new OrderError("hub_unavailable", "Hub RPC does not support manual channel acceptance on this gateway.", 503);
    }
    try {
      let amount = fundingAmountHex;
      if (!amount) {
        const info = await this.hub.nodeInfo().catch(() => null);
        // fnn requires the acceptor to reserve ~99 CKB for closing output capacity.
        amount = info?.auto_accept_channel_ckb_funding_amount ?? "0x24e160300";
      }
      const { channel_id } = await this.hub.acceptChannel({ temporary_channel_id: temporaryChannelId, funding_amount: amount as `0x${string}` });
      return { channelId: channel_id };
    } catch (err) {
      throw new OrderError("accept_failed", `Hub could not accept channel: ${(err as Error).message}`, 502);
    }
  }
}
