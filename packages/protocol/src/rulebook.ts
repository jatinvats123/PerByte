// A sharer's rulebook as a CKB cell: its daily cap, sharing hours and refused uses, written under
// the sharer's own lock. Only the sharer can change it; the gateway reads it from the chain and
// refuses any stream that would break it, and anyone can check the gateway's records against it.
//
// Cell data, 36 bytes (all integers little-endian):
//   0  "PBP1"              magic
//   4  node id (20 bytes)  first 20 bytes of sha256(sharer's Fiber node pubkey)
//  24  daily cap (u32)     MiB per local day; 0 = no cap
//  28  hours mask (u32)    bit h set = sharing allowed in local hour h; 0 = any hour
//  32  UTC offset (i16)    minutes, for local hours and days
//  34  blocked uses (u16)  bit i set = RULEBOOK_CATEGORIES[i] refused
import { sha256 } from "@noble/hashes/sha2.js";
import { ascii, bytesToHex, concatBytes, equalBytes, hexToBytes, readUintLE, uintLE } from "./bytes.ts";

export const RULEBOOK_MAGIC = ascii("PBP1");
export const RULEBOOK_MAGIC_HEX = bytesToHex(RULEBOOK_MAGIC);
export const RULEBOOK_DATA_BYTES = 36;
/** Smallest cell that holds a rulebook under a standard secp256k1 lock: 8 capacity + 53 lock + data. */
export const RULEBOOK_CELL_CKB = 8 + 53 + RULEBOOK_DATA_BYTES;
/** Bit order of the blocked-uses mask. Same values, same order as the protocol's Category. */
export const RULEBOOK_CATEGORIES = ["ad_verification", "price_monitoring", "app_qa", "market_research", "seo_monitoring", "other"] as const;
const MIB = 1024 * 1024;

export interface Rulebook {
  /** 20-byte node id as 0x-hex: see nodeIdOf. */
  nodeId: string;
  dailyCapMiB: number;
  /** Local hours sharing is allowed (0–23); empty = any hour. */
  allowedHours: number[];
  /** The sharer's UTC offset in minutes when it wrote the rulebook. */
  utcOffsetMin: number;
  blockedCategories: string[];
}

export function nodeIdOf(pubkeyHex: string): string {
  return bytesToHex(sha256(hexToBytes(pubkeyHex)).subarray(0, 20));
}

export function encodeRulebook(r: Rulebook): Uint8Array {
  const node = hexToBytes(r.nodeId);
  if (node.length !== 20) throw new Error("node id must be 20 bytes");
  let hours = 0;
  for (const h of r.allowedHours) { if (h < 0 || h > 23) throw new Error("hour out of range"); hours |= 1 << h; }
  let blocked = 0;
  for (const c of r.blockedCategories) {
    const i = RULEBOOK_CATEGORIES.indexOf(c as never);
    if (i < 0) throw new Error(`unknown category ${c}`);
    blocked |= 1 << i;
  }
  if (r.utcOffsetMin < -840 || r.utcOffsetMin > 840) throw new Error("UTC offset out of range");
  const offset = r.utcOffsetMin < 0 ? 0x10000 + r.utcOffsetMin : r.utcOffsetMin;
  return concatBytes(RULEBOOK_MAGIC, node, uintLE(Math.max(0, Math.floor(r.dailyCapMiB)), 4), uintLE(hours >>> 0, 4), uintLE(offset, 2), uintLE(blocked, 2));
}

/** The rulebook in a cell's data, or null if the data is not one. */
export function decodeRulebook(data: Uint8Array | string): Rulebook | null {
  const b = typeof data === "string" ? hexToBytes(data) : data;
  if (b.length !== RULEBOOK_DATA_BYTES || !equalBytes(b.subarray(0, 4), RULEBOOK_MAGIC)) return null;
  const hours = Number(readUintLE(b, 28, 4));
  const rawOffset = Number(readUintLE(b, 32, 2));
  const blocked = Number(readUintLE(b, 34, 2));
  return {
    nodeId: bytesToHex(b.subarray(4, 24)),
    dailyCapMiB: Number(readUintLE(b, 24, 4)),
    allowedHours: Array.from({ length: 24 }, (_, h) => h).filter((h) => hours & (1 << h)),
    utcOffsetMin: rawOffset >= 0x8000 ? rawOffset - 0x10000 : rawOffset,
    blockedCategories: RULEBOOK_CATEGORIES.filter((_, i) => blocked & (1 << i)),
  };
}

/** Minutes east of UTC for an IANA timezone at `at` (DST-aware); 0 if the zone is unknown. */
export function utcOffsetMinutes(timezone: string, at = Date.now()): number {
  try {
    const name = new Intl.DateTimeFormat("en-US", { timeZone: timezone, timeZoneName: "longOffset" })
      .formatToParts(new Date(at)).find((p) => p.type === "timeZoneName")?.value ?? "GMT";
    const m = /GMT([+-])(\d{1,2})(?::(\d{2}))?/.exec(name);
    if (!m) return 0;
    return (m[1] === "-" ? -1 : 1) * (Number(m[2]) * 60 + Number(m[3] ?? 0));
  } catch {
    return 0;
  }
}

/** Builds the rulebook for a sharer's settings. */
export function rulebookFor(pubkey: string, s: { dailyCapMiB: number; allowedHours: number[]; timezone: string; blockedCategories: readonly string[] }, at = Date.now()): Rulebook {
  return {
    nodeId: nodeIdOf(pubkey),
    dailyCapMiB: Math.max(0, Math.ceil(s.dailyCapMiB)),
    allowedHours: [...new Set(s.allowedHours)].filter((h) => h >= 0 && h <= 23).sort((a, b) => a - b),
    utcOffsetMin: utcOffsetMinutes(s.timezone, at),
    blockedCategories: RULEBOOK_CATEGORIES.filter((c) => s.blockedCategories.includes(c)),
  };
}

export const sameRulebook = (a: Rulebook, b: Rulebook) => bytesToHex(encodeRulebook(a)) === bytesToHex(encodeRulebook(b));

/** Start (UTC ms) of the sharer's local day containing `at`. */
export function localDayStart(at: number, utcOffsetMin: number): number {
  const shifted = at + utcOffsetMin * 60_000;
  return shifted - (((shifted % 86_400_000) + 86_400_000) % 86_400_000) - utcOffsetMin * 60_000;
}

export const localHour = (at: number, utcOffsetMin: number) => new Date(at + utcOffsetMin * 60_000).getUTCHours();

/**
 * Why `r` refuses a new stream for `category` at `at`, or null if it allows it. `usedTodayBytes`
 * counts bytes of the sharer's streams that closed earlier in the same local day.
 */
export function rulebookRefusal(r: Rulebook, req: { category: string; at: number; usedTodayBytes: number }): string | null {
  if (r.blockedCategories.includes(req.category)) return `refuses ${req.category}`;
  if (r.allowedHours.length > 0 && !r.allowedHours.includes(localHour(req.at, r.utcOffsetMin))) return "outside sharing hours";
  if (r.dailyCapMiB > 0 && req.usedTodayBytes >= r.dailyCapMiB * MIB) return "daily cap reached";
  return null;
}
