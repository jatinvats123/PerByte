// Types for the fnn v0.10.x JSON-RPC API, as documented in the fnn RPC README.
// Integers and byte strings arrive as `0x` hex; decode them with hex.ts helpers.
import type { Hex } from "./hex.ts";

/** 32-byte hash, `0x` hex. */
export type Hash256 = Hex;
/** Compressed secp256k1 public key, hex (fnn emits it without `0x`). */
export type Pubkey = string;

export interface Script {
  code_hash: Hash256;
  hash_type: "type" | "data" | "data1" | "data2";
  args: Hex;
}

export interface OutPoint {
  tx_hash: Hash256;
  index: Hex;
}

export type Currency = "Fibb" | "Fibt" | "Fibd";
export type HashAlgorithm = "ckb_hash" | "sha256";

export interface NodeInfo {
  version: string;
  commit_hash: string;
  pubkey: Pubkey;
  features: string[];
  node_name?: string | null;
  addresses: string[];
  chain_hash: Hash256;
  open_channel_auto_accept_min_ckb_funding_amount: Hex;
  auto_accept_channel_ckb_funding_amount: Hex;
  default_funding_lock_script: Script;
  tlc_expiry_delta: Hex;
  tlc_min_value: Hex;
  tlc_fee_proportional_millionths: Hex;
  channel_count: Hex;
  pending_channel_count: Hex;
  peers_count: Hex;
  udt_cfg_infos: unknown;
}

export interface PeerInfo {
  pubkey: Pubkey;
  address: string;
}

export type ChannelStateName =
  | "NegotiatingFunding"
  | "CollaboratingFundingTx"
  | "SigningCommitment"
  | "AwaitingTxSignatures"
  | "AwaitingChannelReady"
  | "ChannelReady"
  | "ShuttingDown"
  | "Closed"
  | "Stale";

export interface ChannelState {
  state_name: ChannelStateName;
  state_flags?: string | string[] | null;
}

export interface Htlc {
  id: Hex;
  amount: Hex;
  payment_hash: Hash256;
  expiry: Hex;
  forwarding_channel_id?: Hash256 | null;
  forwarding_tlc_id?: Hex | null;
  status: unknown;
}

export interface Channel {
  channel_id: Hash256;
  is_public: boolean;
  is_acceptor: boolean;
  is_one_way: boolean;
  channel_outpoint?: Hex | OutPoint | null;
  pubkey: Pubkey;
  funding_udt_type_script?: Script | null;
  state: ChannelState;
  local_balance: Hex;
  offered_tlc_balance: Hex;
  remote_balance: Hex;
  received_tlc_balance: Hex;
  pending_tlcs: Htlc[];
  latest_commitment_transaction_hash?: Hash256 | null;
  created_at: Hex;
  enabled: boolean;
  tlc_expiry_delta: Hex;
  tlc_fee_proportional_millionths: Hex;
  shutdown_transaction_hash?: Hash256 | null;
  failure_detail?: string | null;
}

export interface OpenChannelParams {
  pubkey: Pubkey;
  funding_amount: Hex;
  public?: boolean;
  one_way?: boolean;
  funding_udt_type_script?: Script;
  shutdown_script?: Script;
  commitment_delay_epoch?: Hex;
  commitment_fee_rate?: Hex;
  funding_fee_rate?: Hex;
  tlc_expiry_delta?: Hex;
  tlc_min_value?: Hex;
  tlc_fee_proportional_millionths?: Hex;
  max_tlc_value_in_flight?: Hex;
  max_tlc_number_in_flight?: Hex;
}

export interface AcceptChannelParams {
  temporary_channel_id: Hash256;
  funding_amount: Hex;
  shutdown_script?: Script;
  max_tlc_value_in_flight?: Hex;
  max_tlc_number_in_flight?: Hex;
  tlc_min_value?: Hex;
  tlc_fee_proportional_millionths?: Hex;
  tlc_expiry_delta?: Hex;
}

export interface ListChannelsParams {
  pubkey?: Pubkey;
  include_closed?: boolean;
  only_pending?: boolean;
}

export interface ShutdownChannelParams {
  channel_id: Hash256;
  close_script?: Script;
  fee_rate?: Hex;
  force?: boolean;
}

export type InvoiceStatus = "Open" | "Cancelled" | "Expired" | "Received" | "Paid";

export interface InvoiceAttribute {
  [key: string]: unknown;
}

export interface CkbInvoice {
  currency: Currency;
  amount?: Hex | null;
  signature?: string | null;
  data: {
    timestamp: Hex;
    payment_hash: Hash256;
    attrs: InvoiceAttribute[];
  };
}

export interface NewInvoiceParams {
  amount: Hex;
  currency: Currency;
  description?: string;
  payment_preimage?: Hash256;
  /** Setting a hash (without preimage) creates a hold invoice. */
  payment_hash?: Hash256;
  /** Seconds. */
  expiry?: Hex;
  fallback_address?: string;
  /** Milliseconds; 16 h minimum, 14 days maximum. */
  final_expiry_delta?: Hex;
  udt_type_script?: Script;
  hash_algorithm?: HashAlgorithm;
  allow_mpp?: boolean;
  allow_trampoline_routing?: boolean;
}

export interface InvoiceResult {
  invoice_address: string;
  invoice: CkbInvoice;
}

export interface GetInvoiceResult extends InvoiceResult {
  status: InvoiceStatus;
}

export type PaymentStatus = "Created" | "Inflight" | "Success" | "Failed";

/** u32 record type (hex) → value bytes (hex, even length). Total ≤ 2048 bytes. */
export type CustomRecords = Record<Hex, Hex>;

export interface SessionRoute {
  nodes: { pubkey: Pubkey; amount: Hex; channel_outpoint: OutPoint | Hex }[];
}

export interface PaymentResult {
  payment_hash: Hash256;
  payment_preimage?: Hash256 | null;
  status: PaymentStatus;
  created_at: Hex;
  last_updated_at: Hex;
  failed_error?: string | null;
  fee: Hex;
  custom_records?: CustomRecords | null;
  routers?: SessionRoute[];
}

export interface HopHint {
  pubkey: Pubkey;
  /** fnn 0.10 takes the outpoint as list_channels prints it: 0x + tx hash + u32 index (little-endian). */
  channel_outpoint: Hex;
  fee_rate: Hex;
  tlc_expiry_delta: Hex;
}

export interface SendPaymentParams {
  target_pubkey?: Pubkey;
  amount?: Hex;
  payment_hash?: Hash256;
  final_tlc_expiry_delta?: Hex;
  tlc_expiry_limit?: Hex;
  invoice?: string;
  /** Seconds. */
  timeout?: Hex;
  max_fee_amount?: Hex;
  /** Per thousand; fnn default 5 (0.5%). */
  max_fee_rate?: Hex;
  max_parts?: Hex;
  trampoline_hops?: Pubkey[];
  keysend?: boolean;
  udt_type_script?: Script;
  allow_self_payment?: boolean;
  custom_records?: CustomRecords;
  hop_hints?: HopHint[];
  dry_run?: boolean;
}

export interface ListPaymentsParams {
  status?: PaymentStatus;
  limit?: Hex;
  after?: Hash256;
}

export interface ListPaymentsResult {
  payments: PaymentResult[];
  last_cursor?: Hash256 | null;
}

export interface GraphNode {
  node_name?: string;
  version?: string;
  addresses: string[];
  features?: string[];
  pubkey: Pubkey;
  timestamp: Hex;
  chain_hash: Hash256;
  auto_accept_min_ckb_funding_amount?: Hex;
  udt_cfg_infos?: unknown;
}

export interface GraphChannel {
  channel_outpoint: OutPoint | Hex;
  node1: Pubkey;
  node2: Pubkey;
  created_timestamp: Hex;
  update_info_of_node1?: unknown;
  update_info_of_node2?: unknown;
  capacity: Hex;
  chain_hash: Hash256;
  udt_type_script?: Script | null;
}

export interface GraphPageParams {
  limit?: Hex;
  after?: Hex;
}

export interface ConnectPeerParams {
  address?: string;
  pubkey?: Pubkey;
  save?: boolean;
  addr_type?: "tcp" | "ws" | "wss";
}
