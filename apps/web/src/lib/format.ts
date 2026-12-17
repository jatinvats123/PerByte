const SHANNONS = 100_000_000n;

/** Shannons (bigint or decimal string) → "12.5" CKB, trimmed, at most `decimals` places. */
export function ckb(shannons: bigint | string | number, decimals = 4): string {
  const v = typeof shannons === "bigint" ? shannons : BigInt(shannons);
  const neg = v < 0n;
  const abs = neg ? -v : v;
  const whole = abs / SHANNONS;
  let frac = (abs % SHANNONS).toString().padStart(8, "0").slice(0, decimals).replace(/0+$/, "");
  if (whole === 0n && frac === "" && abs > 0n) frac = "0".repeat(decimals - 1) + "1"; // never show a tiny amount as 0
  return `${neg ? "-" : ""}${whole.toLocaleString("en-US")}${frac ? "." + frac : ""}`;
}

/** CKB as typed by a person → shannons, or null if not a valid amount. */
export function parseCkb(text: string): bigint | null {
  const m = /^\s*(\d+)(?:\.(\d{1,8}))?\s*$/.exec(text);
  if (!m) return null;
  return BigInt(m[1]!) * SHANNONS + BigInt((m[2] ?? "").padEnd(8, "0"));
}

const UNITS = ["B", "KiB", "MiB", "GiB", "TiB"];

export function bytes(n: number, digits = 1): string {
  if (!Number.isFinite(n) || n <= 0) return "0 B";
  const i = Math.min(UNITS.length - 1, Math.floor(Math.log(n) / Math.log(1024)));
  const v = n / 1024 ** i;
  return `${i === 0 ? v.toFixed(0) : v.toFixed(v >= 100 ? 0 : digits)} ${UNITS[i]}`;
}

export function ago(ms: number | null | undefined, now = Date.now()): string {
  if (!ms) return "never";
  const s = Math.max(0, Math.round((now - ms) / 1000));
  if (s < 5) return "just now";
  if (s < 60) return `${s}s ago`;
  const m = Math.round(s / 60);
  if (m < 60) return `${m} min ago`;
  const h = Math.round(m / 60);
  if (h < 48) return `${h} h ago`;
  return new Date(ms).toLocaleDateString(undefined, { month: "short", day: "numeric" });
}

export function clock(ms: number): string {
  return new Date(ms).toLocaleTimeString(undefined, { hour: "2-digit", minute: "2-digit", second: "2-digit" });
}

export function duration(ms: number): string {
  const s = Math.floor(ms / 1000);
  if (s < 60) return `${s}s`;
  const m = Math.floor(s / 60);
  if (m < 60) return `${m}m ${s % 60}s`;
  return `${Math.floor(m / 60)}h ${m % 60}m`;
}

export function shortKey(hex: string, head = 8, tail = 6): string {
  const h = hex.replace(/^0x/, "");
  return h.length <= head + tail + 1 ? h : `${h.slice(0, head)}…${h.slice(-tail)}`;
}

export const CATEGORY_LABELS: Record<string, string> = {
  ad_verification: "Ad verification",
  price_monitoring: "Price monitoring",
  app_qa: "App and site QA",
  market_research: "Market research",
  seo_monitoring: "SEO monitoring",
  other: "Other",
};

const regionNames = typeof Intl.DisplayNames === "function" ? new Intl.DisplayNames(["en"], { type: "region" }) : null;
export function countryName(code: string): string {
  try {
    return regionNames?.of(code.toUpperCase()) ?? code;
  } catch {
    return code;
  }
}
