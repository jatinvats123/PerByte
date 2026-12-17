export const MIB = 1024 * 1024;

/** Cost of `bytes` at `pricePerMiB` shannons, rounded up to the next shannon. */
export function costForBytes(bytes: number, pricePerMiB: bigint): bigint {
  if (!Number.isInteger(bytes) || bytes < 0) throw new RangeError(`costForBytes: bad byte count ${bytes}`);
  const num = BigInt(bytes) * pricePerMiB;
  const den = BigInt(MIB);
  return (num + den - 1n) / den;
}

/** Bytes a balance can buy at `pricePerMiB` (floor). */
export function bytesForBalance(balance: bigint, pricePerMiB: bigint): number {
  if (pricePerMiB <= 0n) throw new RangeError("price must be > 0");
  const bytes = (balance * BigInt(MIB)) / pricePerMiB;
  return bytes > BigInt(Number.MAX_SAFE_INTEGER) ? Number.MAX_SAFE_INTEGER : Number(bytes);
}

/** Platform margin per MiB given buyer and sharer prices. */
export function marginPerMiB(buyerPricePerMiB: bigint, sharerPricePerMiB: bigint): bigint {
  return buyerPricePerMiB - sharerPricePerMiB;
}
