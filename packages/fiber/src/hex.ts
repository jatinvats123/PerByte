/** A `0x`-prefixed hex string, the encoding fnn uses for every integer and byte field. */
export type Hex = `0x${string}`;

/** Encodes a non-negative integer the way fnn expects: minimal `0x` hex (`0x0` for zero). */
export function toHex(value: bigint | number): Hex {
  const n = typeof value === "number" ? numberToBigInt(value) : value;
  if (n < 0n) throw new RangeError(`toHex: negative value ${n}`);
  return `0x${n.toString(16)}`;
}

/** Decodes an fnn hex integer. Accepts `0x`-prefixed hex only. */
export function hexToBigInt(value: string): bigint {
  if (!/^0x[0-9a-fA-F]+$/.test(value)) throw new TypeError(`hexToBigInt: not a hex integer: ${JSON.stringify(value)}`);
  return BigInt(value);
}

/** Decodes an fnn hex integer that must fit safely in a JS number (counts, timestamps). */
export function hexToNumber(value: string): number {
  const n = hexToBigInt(value);
  if (n > BigInt(Number.MAX_SAFE_INTEGER)) throw new RangeError(`hexToNumber: ${value} exceeds Number.MAX_SAFE_INTEGER`);
  return Number(n);
}

/** Encodes raw bytes as `0x` hex (always an even number of digits). */
export function bytesToHex(bytes: Uint8Array): Hex {
  let s = "0x";
  for (const b of bytes) s += b.toString(16).padStart(2, "0");
  return s as Hex;
}

/** Decodes `0x` hex into raw bytes. Rejects odd-length input, which fnn also rejects. */
export function hexToBytes(value: string): Uint8Array {
  const body = value.startsWith("0x") ? value.slice(2) : value;
  if (body.length % 2 !== 0) throw new TypeError(`hexToBytes: odd-length hex ${JSON.stringify(value)}`);
  if (!/^[0-9a-fA-F]*$/.test(body)) throw new TypeError(`hexToBytes: invalid hex ${JSON.stringify(value)}`);
  const out = new Uint8Array(body.length / 2);
  for (let i = 0; i < out.length; i++) out[i] = parseInt(body.slice(i * 2, i * 2 + 2), 16);
  return out;
}

export function utf8ToHex(text: string): Hex {
  return bytesToHex(new TextEncoder().encode(text));
}

export function hexToUtf8(value: string): string {
  return new TextDecoder().decode(hexToBytes(value));
}

/**
 * Encodes an unsigned integer as fixed-width big-endian bytes (default 8 = u64).
 * Payment custom-record values must be whole bytes; `toHex(1)` = `0x1` is rejected by fnn.
 */
export function uintToFixedHex(value: bigint | number, byteLength = 8): Hex {
  const n = typeof value === "number" ? numberToBigInt(value) : value;
  if (n < 0n) throw new RangeError(`uintToFixedHex: negative value ${n}`);
  const hex = n.toString(16);
  if (hex.length > byteLength * 2) throw new RangeError(`uintToFixedHex: ${n} does not fit in ${byteLength} bytes`);
  return `0x${hex.padStart(byteLength * 2, "0")}`;
}

function numberToBigInt(value: number): bigint {
  if (!Number.isSafeInteger(value)) throw new RangeError(`expected a safe integer, got ${value}`);
  return BigInt(value);
}
