// Destination policy shared by the gateway (buyer allowlists) and the sharer agent
// (which must never let buyer traffic reach its own LAN, router or loopback).

/** Lowercases, strips one trailing dot, and validates a DNS hostname. Returns null if invalid. */
export function normalizeHost(host: string): string | null {
  let h = host.trim().toLowerCase();
  if (h.endsWith(".")) h = h.slice(0, -1);
  if (h.length === 0 || h.length > 253) return null;
  if (isIpLiteral(h)) return h;
  const labels = h.split(".");
  if (labels.length < 2) return null;
  for (const l of labels) if (!/^[a-z0-9]([a-z0-9-]{0,61}[a-z0-9])?$/.test(l)) return null;
  return h;
}

export function isIpLiteral(host: string): boolean {
  return /^\d{1,3}(\.\d{1,3}){3}$/.test(host) || host.includes(":");
}

/**
 * Allowlist pattern semantics:
 *   "example.com"    matches example.com only
 *   "*.example.com"  matches any subdomain of example.com (not the apex)
 */
export function matchesPattern(host: string, pattern: string): boolean {
  const h = normalizeHost(host);
  const p = pattern.trim().toLowerCase();
  if (!h || !p) return false;
  if (p.startsWith("*.")) {
    const base = p.slice(2);
    return h.endsWith("." + base) && h.length > base.length + 1;
  }
  return h === p;
}

export function validatePattern(pattern: string): string | null {
  const p = pattern.trim().toLowerCase();
  const base = p.startsWith("*.") ? p.slice(2) : p;
  if (isIpLiteral(base)) return "IP addresses are not allowed; use a domain";
  return normalizeHost(base) ? null : "not a valid domain";
}

export interface Allowlist {
  patterns: string[];
  ports: number[];
}

export const DEFAULT_PORTS = [443, 80];

export type PolicyDecision = { allowed: true } | { allowed: false; reason: string };

/** Gateway-side check of a buyer's requested destination. IP literals are always refused. */
export function checkDestination(host: string, port: number, allowlist: Allowlist): PolicyDecision {
  const h = normalizeHost(host);
  if (!h) return { allowed: false, reason: "invalid host" };
  if (isIpLiteral(h)) return { allowed: false, reason: "IP destinations are not allowed" };
  if (!allowlist.ports.includes(port)) return { allowed: false, reason: `port ${port} not allowed` };
  if (!allowlist.patterns.some((p) => matchesPattern(h, p))) return { allowed: false, reason: `${h} is not on this buyer's allowlist` };
  return { allowed: true };
}

function ipv4ToInt(ip: string): number | null {
  const parts = ip.split(".").map(Number);
  if (parts.length !== 4 || parts.some((n) => !Number.isInteger(n) || n < 0 || n > 255)) return null;
  return ((parts[0]! << 24) >>> 0) + (parts[1]! << 16) + (parts[2]! << 8) + parts[3]!;
}

const V4_BLOCKED: [string, number][] = [
  ["0.0.0.0", 8], ["10.0.0.0", 8], ["100.64.0.0", 10], ["127.0.0.0", 8], ["169.254.0.0", 16],
  ["172.16.0.0", 12], ["192.0.0.0", 24], ["192.0.2.0", 24], ["192.168.0.0", 16], ["198.18.0.0", 15],
  ["198.51.100.0", 24], ["203.0.113.0", 24], ["224.0.0.0", 4], ["240.0.0.0", 4],
];

/**
 * True for addresses a sharer must never connect to on a buyer's behalf: loopback, private,
 * link-local, CGNAT, multicast, documentation and reserved ranges (IPv4 and IPv6).
 * The agent checks the *resolved* address, defeating DNS names that point at a LAN.
 */
export function isPrivateAddress(ip: string): boolean {
  const v4 = ipv4ToInt(ip);
  if (v4 !== null) {
    return V4_BLOCKED.some(([base, bits]) => {
      const mask = bits === 0 ? 0 : (~0 << (32 - bits)) >>> 0;
      return ((v4 & mask) >>> 0) === ((ipv4ToInt(base)! & mask) >>> 0);
    });
  }
  const v6 = ip.toLowerCase().split("%")[0]!;
  if (v6 === "::" || v6 === "::1") return true;
  const mapped = /^::ffff:(\d+\.\d+\.\d+\.\d+)$/.exec(v6);
  if (mapped) return isPrivateAddress(mapped[1]!);
  // fc00::/7 unique-local, fe80::/10 link-local, ff00::/8 multicast, 2001:db8::/32 documentation
  return /^(fc|fd|fe[89ab]|ff)/.test(v6) || v6.startsWith("2001:db8:");
}

const LOCAL_SUFFIXES = [".localhost", ".local", ".internal", ".lan", ".home", ".arpa", ".corp", ".home.arpa"];

/**
 * Checks a URL for a fetch job, on every side (gateway, desktop agent, browser extension).
 * Only https on the default port, to a public DNS name: no IP literals, no localhost or LAN names,
 * no credentials in the URL. Returns the normalized host, or the reason it is refused.
 */
export function checkFetchUrl(raw: string): { ok: true; url: URL; host: string } | { ok: false; reason: string } {
  let url: URL;
  try {
    url = new URL(raw);
  } catch {
    return { ok: false, reason: "not a valid URL" };
  }
  if (url.protocol !== "https:") return { ok: false, reason: "only https:// URLs can be fetched" };
  if (url.username || url.password) return { ok: false, reason: "URLs with credentials are not allowed" };
  if (url.port && url.port !== "443") return { ok: false, reason: "only the default https port is allowed" };
  const host = normalizeHost(url.hostname.replace(/^\[|\]$/g, ""));
  if (!host) return { ok: false, reason: "invalid host" };
  if (isIpLiteral(host)) return { ok: false, reason: "IP destinations are not allowed" };
  if (host === "localhost" || LOCAL_SUFFIXES.some((s) => host.endsWith(s))) return { ok: false, reason: "local network names are not allowed" };
  return { ok: true, url, host };
}
