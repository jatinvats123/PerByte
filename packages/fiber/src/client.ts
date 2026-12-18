import { FiberRpcError, FiberTransportError } from "./errors.ts";
import type {
  AcceptChannelParams,
  Channel,
  ConnectPeerParams,
  GetInvoiceResult,
  GraphChannel,
  GraphNode,
  GraphPageParams,
  Hash256,
  InvoiceResult,
  ListChannelsParams,
  ListPaymentsParams,
  ListPaymentsResult,
  NewInvoiceParams,
  NodeInfo,
  OpenChannelParams,
  PaymentResult,
  PeerInfo,
  Pubkey,
  SendPaymentParams,
  ShutdownChannelParams,
} from "./types.ts";

export interface FiberClientOptions {
  /** fnn JSON-RPC endpoint, e.g. `http://127.0.0.1:8227`. */
  url: string;
  /** Label used in error messages and logs, e.g. `gateway`. */
  name?: string;
  /** Per-request timeout. Default 30 s. */
  timeoutMs?: number;
  /** Injectable fetch, for tests. */
  fetch?: typeof fetch;
}

/**
 * Typed client for the fnn JSON-RPC API. Works in Node and browsers (uses fetch).
 * Every method maps 1:1 to an fnn RPC; params and results keep fnn's hex encoding.
 */
export class FiberClient {
  readonly url: string;
  readonly name: string;
  private readonly timeoutMs: number;
  private readonly fetchImpl: typeof fetch;
  private nextId = 1;

  constructor(options: FiberClientOptions) {
    this.url = options.url;
    this.name = options.name ?? options.url;
    this.timeoutMs = options.timeoutMs ?? 30_000;
    this.fetchImpl = options.fetch ?? globalThis.fetch.bind(globalThis);
  }

  /** Low-level call. `params` is wrapped in the single-element array fnn expects. */
  async call<T>(method: string, params?: object): Promise<T> {
    const id = this.nextId++;
    const body = JSON.stringify({ jsonrpc: "2.0", id, method, params: params === undefined ? [] : [params] });
    let response: Response;
    try {
      response = await this.fetchImpl(this.url, {
        method: "POST",
        headers: { "Content-Type": "application/json" },
        body,
        signal: AbortSignal.timeout(this.timeoutMs),
      });
    } catch (err) {
      const reason = err instanceof Error && err.name === "TimeoutError" ? `timed out after ${this.timeoutMs} ms` : `request failed: ${String(err)}`;
      throw new FiberTransportError(this.name, method, reason, { cause: err });
    }
    const text = await response.text();
    let json: { result?: T; error?: { code: number; message: string; data?: unknown } };
    try {
      json = JSON.parse(text);
    } catch (err) {
      throw new FiberTransportError(this.name, method, `HTTP ${response.status}, non-JSON body: ${text.slice(0, 200)}`, { cause: err });
    }
    if (json.error) throw new FiberRpcError(this.name, method, json.error.code, json.error.message, json.error.data);
    if (!("result" in json)) throw new FiberTransportError(this.name, method, `HTTP ${response.status}, response has neither result nor error`);
    return json.result as T;
  }

  // ── Info & peers ───────────────────────────────────────────────────────────
  nodeInfo(): Promise<NodeInfo> {
    return this.call("node_info");
  }

  connectPeer(params: ConnectPeerParams): Promise<null> {
    return this.call("connect_peer", params);
  }

  disconnectPeer(pubkey: Pubkey): Promise<null> {
    return this.call("disconnect_peer", { pubkey });
  }

  async listPeers(): Promise<PeerInfo[]> {
    return (await this.call<{ peers: PeerInfo[] }>("list_peers")).peers;
  }

  // ── Channels ───────────────────────────────────────────────────────────────
  openChannel(params: OpenChannelParams): Promise<{ temporary_channel_id: Hash256 }> {
    return this.call("open_channel", params);
  }

  acceptChannel(params: AcceptChannelParams): Promise<{ channel_id: Hash256 }> {
    return this.call("accept_channel", params);
  }

  async listChannels(params: ListChannelsParams = {}): Promise<Channel[]> {
    return (await this.call<{ channels: Channel[] }>("list_channels", params)).channels;
  }

  shutdownChannel(params: ShutdownChannelParams): Promise<null> {
    return this.call("shutdown_channel", params);
  }

  abandonChannel(channelId: Hash256): Promise<null> {
    return this.call("abandon_channel", { channel_id: channelId });
  }

  // ── Invoices ───────────────────────────────────────────────────────────────
  newInvoice(params: NewInvoiceParams): Promise<InvoiceResult> {
    return this.call("new_invoice", params);
  }

  async parseInvoice(invoice: string): Promise<InvoiceResult["invoice"]> {
    return (await this.call<{ invoice: InvoiceResult["invoice"] }>("parse_invoice", { invoice })).invoice;
  }

  getInvoice(paymentHash: Hash256): Promise<GetInvoiceResult> {
    return this.call("get_invoice", { payment_hash: paymentHash });
  }

  cancelInvoice(paymentHash: Hash256): Promise<GetInvoiceResult> {
    return this.call("cancel_invoice", { payment_hash: paymentHash });
  }

  settleInvoice(paymentHash: Hash256, paymentPreimage: Hash256): Promise<null> {
    return this.call("settle_invoice", { payment_hash: paymentHash, payment_preimage: paymentPreimage });
  }

  // ── Payments ───────────────────────────────────────────────────────────────
  sendPayment(params: SendPaymentParams): Promise<PaymentResult> {
    return this.call("send_payment", params);
  }

  getPayment(paymentHash: Hash256): Promise<PaymentResult> {
    return this.call("get_payment", { payment_hash: paymentHash });
  }

  listPayments(params: ListPaymentsParams = {}): Promise<ListPaymentsResult> {
    return this.call("list_payments", params);
  }

  // ── Graph ──────────────────────────────────────────────────────────────────
  graphNodes(params: GraphPageParams = {}): Promise<{ nodes: GraphNode[]; last_cursor: string }> {
    return this.call("graph_nodes", params);
  }

  graphChannels(params: GraphPageParams = {}): Promise<{ channels: GraphChannel[]; last_cursor: string }> {
    return this.call("graph_channels", params);
  }
}
