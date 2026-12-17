/** 1 CKB = 10^8 shannons. All Fiber amounts for native CKB are in shannons. */
export const SHANNONS_PER_CKB = 100_000_000n;

export function ckbToShannons(ckb: number | string): bigint {
  const text = typeof ckb === "number" ? ckb.toFixed(8) : ckb.trim();
  const m = /^(\d+)(?:\.(\d{1,8}))?$/.exec(text);
  if (!m) throw new TypeError(`ckbToShannons: invalid CKB amount ${JSON.stringify(ckb)}`);
  const whole = BigInt(m[1]!);
  const frac = BigInt((m[2] ?? "").padEnd(8, "0"));
  return whole * SHANNONS_PER_CKB + frac;
}

/**
 * Formats shannons as a CKB decimal string, trimming trailing zeros
 * (`formatCkb(150_000_000n)` → `"1.5"`). `maxDecimals` rounds down.
 */
export function formatCkb(shannons: bigint, maxDecimals = 8): string {
  const negative = shannons < 0n;
  const abs = negative ? -shannons : shannons;
  const whole = abs / SHANNONS_PER_CKB;
  let frac = (abs % SHANNONS_PER_CKB).toString().padStart(8, "0").slice(0, Math.max(0, Math.min(8, maxDecimals)));
  frac = frac.replace(/0+$/, "");
  return `${negative ? "-" : ""}${whole}${frac ? "." + frac : ""}`;
}
