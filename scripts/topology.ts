// Single source of truth for the local Fiber testnet topology PerByte runs on.
//
//   wallet ──► hub ──► sharer          payments for bandwidth: gateway → hub → sharer
//   gateway ─► hub                     buyer top-ups:          wallet → hub → gateway
//   hub ─────► gateway
//
// The hub plays the LSP role: it funds the channel to each sharer so a new sharer can
// receive from the first MiB without depositing anything.

export type NodeName = "gateway" | "hub" | "sharer" | "wallet";

export interface NodeSpec {
  rpc: number;
  p2p: number;
  ws?: number;
  role: string;
}

export const NODES: Record<NodeName, NodeSpec> = {
  gateway: { rpc: 8227, p2p: 8228, role: "Gateway: pays sharers per MiB, issues buyer top-up invoices" },
  hub: { rpc: 8237, p2p: 8238, ws: 8239, role: "Hub / LSP: routes payments, provides sharer liquidity" },
  sharer: { rpc: 8247, p2p: 8248, role: "Sharer: receives per-MiB payments for bandwidth" },
  wallet: { rpc: 8257, p2p: 8258, role: "Demo buyer wallet: pays top-up invoices" },
};

export interface ChannelSpec {
  /** Funder (opener) of the channel. Its balance starts on its side. */
  from: NodeName;
  to: NodeName;
  fundingCkb: number;
  why: string;
}

/** Opened in order; each open waits for the previous one (a funder's cells can't fund two opens at once). */
export const CHANNELS: ChannelSpec[] = [
  { from: "gateway", to: "hub", fundingCkb: 2000, why: "outbound liquidity for paying sharers" },
  { from: "hub", to: "sharer", fundingCkb: 2000, why: "inbound liquidity so the sharer can receive" },
  { from: "wallet", to: "hub", fundingCkb: 1000, why: "demo buyer can pay top-up invoices" },
  { from: "hub", to: "gateway", fundingCkb: 1000, why: "inbound liquidity so the gateway can receive top-ups" },
];

export const rpcUrl = (name: NodeName, host = "127.0.0.1") => `http://${host}:${NODES[name].rpc}`;
