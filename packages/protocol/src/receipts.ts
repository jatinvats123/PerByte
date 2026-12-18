// Bandwidth receipts: every per-MiB Fiber payment, with the preimage the gateway learned when it
// settled. sha256(preimage) = payment hash proves the sharer's node released it, which it only does
// once paid. Each day's receipts are hashed into a Merkle root that the operator anchors in a CKB
// cell, so the published list cannot be edited afterwards without the chain showing it.
//
// Leaf  = sha256(0x00 | payment hash 32 | preimage 32 | amount u128 LE | sharer pubkey 33 | settled ms u64 LE)
// Node  = sha256(0x01 | left | right); an odd node is carried up unchanged.
// Order = settled time, then payment hash.
//
// Anchor cell data, 60 bytes: "PBR1" | day u32 (yyyymmdd, UTC) | covers up to ms u64 | count u32 |
//                             total shannons u64 | root 32
import { sha256 } from "@noble/hashes/sha2.js";
import { ascii, bytesToHex, concatBytes, equalBytes, hexToBytes, readUintLE, uintLE, type HexString } from "./bytes.ts";

export interface Receipt {
  paymentHash: string;
  preimage: string;
  /** Shannons, decimal string. */
  amount: string;
  /** The sharer's Fiber node pubkey (33 bytes, hex). */
  sharer: string;
  settledAt: number;
}

export const ANCHOR_MAGIC = ascii("PBR1");
export const ANCHOR_MAGIC_HEX = bytesToHex(ANCHOR_MAGIC);
export const ANCHOR_DATA_BYTES = 60;

/** sha256(preimage) equals the payment hash (the hash algorithm PerByte invoices use). */
export function preimageMatches(preimage: string, paymentHash: string): boolean {
  try {
    return equalBytes(sha256(hexToBytes(preimage)), hexToBytes(paymentHash));
  } catch {
    return false;
  }
}

export function receiptLeaf(r: Receipt): Uint8Array {
  return sha256(concatBytes(
    new Uint8Array([0]),
    hexToBytes(r.paymentHash),
    hexToBytes(r.preimage),
    uintLE(BigInt(r.amount), 16),
    hexToBytes(r.sharer),
    uintLE(r.settledAt, 8),
  ));
}

export const orderReceipts = <T extends Receipt>(rs: T[]): T[] =>
  [...rs].sort((a, b) => a.settledAt - b.settledAt || (a.paymentHash < b.paymentHash ? -1 : a.paymentHash > b.paymentHash ? 1 : 0));

const node = (l: Uint8Array, r: Uint8Array) => sha256(concatBytes(new Uint8Array([1]), l, r));

export function merkleRoot(leaves: Uint8Array[]): Uint8Array {
  if (leaves.length === 0) return new Uint8Array(32);
  let level = leaves;
  while (level.length > 1) {
    const next: Uint8Array[] = [];
    for (let i = 0; i < level.length; i += 2) next.push(i + 1 < level.length ? node(level[i]!, level[i + 1]!) : level[i]!);
    level = next;
  }
  return level[0]!;
}

export interface ProofStep { hash: HexString; side: "left" | "right" }

/** Sibling hashes from leaf `index` up to the root. */
export function merkleProof(leaves: Uint8Array[], index: number): ProofStep[] {
  const steps: ProofStep[] = [];
  let level = leaves;
  let i = index;
  while (level.length > 1) {
    const sib = i % 2 === 0 ? i + 1 : i - 1;
    if (sib < level.length) steps.push({ hash: bytesToHex(level[sib]!), side: i % 2 === 0 ? "right" : "left" });
    const next: Uint8Array[] = [];
    for (let j = 0; j < level.length; j += 2) next.push(j + 1 < level.length ? node(level[j]!, level[j + 1]!) : level[j]!);
    level = next;
    i = Math.floor(i / 2);
  }
  return steps;
}

export function verifyProof(leaf: Uint8Array, steps: ProofStep[], root: Uint8Array | string): boolean {
  let h = leaf;
  for (const s of steps) h = s.side === "right" ? node(h, hexToBytes(s.hash)) : node(hexToBytes(s.hash), h);
  return equalBytes(h, typeof root === "string" ? hexToBytes(root) : root);
}

/** UTC day as yyyymmdd. */
export const utcDay = (at: number) => {
  const d = new Date(at);
  return d.getUTCFullYear() * 10000 + (d.getUTCMonth() + 1) * 100 + d.getUTCDate();
};
export const utcDayStart = (day: number) => Date.UTC(Math.floor(day / 10000), Math.floor(day / 100) % 100 - 1, day % 100);

export interface Anchor { day: number; upTo: number; count: number; total: bigint; root: HexString }

export function summarize(day: number, upTo: number, receipts: Receipt[]): Anchor {
  const ordered = orderReceipts(receipts);
  return {
    day,
    upTo,
    count: ordered.length,
    total: ordered.reduce((n, r) => n + BigInt(r.amount), 0n),
    root: bytesToHex(merkleRoot(ordered.map(receiptLeaf))),
  };
}

export function encodeAnchor(a: Anchor): Uint8Array {
  return concatBytes(ANCHOR_MAGIC, uintLE(a.day, 4), uintLE(a.upTo, 8), uintLE(a.count, 4), uintLE(a.total, 8), hexToBytes(a.root));
}

export function decodeAnchor(data: Uint8Array | string): Anchor | null {
  const b = typeof data === "string" ? hexToBytes(data) : data;
  if (b.length !== ANCHOR_DATA_BYTES || !equalBytes(b.subarray(0, 4), ANCHOR_MAGIC)) return null;
  return {
    day: Number(readUintLE(b, 4, 4)),
    upTo: Number(readUintLE(b, 8, 8)),
    count: Number(readUintLE(b, 16, 4)),
    total: readUintLE(b, 20, 8),
    root: bytesToHex(b.subarray(28, 60)),
  };
}
