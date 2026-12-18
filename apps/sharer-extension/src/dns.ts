// Resolves a host over DNS-over-HTTPS so the sharer can refuse names that point into its own
// network (router, NAS, LAN devices). A browser exposes no remote address for fetch(), so this
// check runs before the request and again on the final host after redirects.
import { isPrivateAddress } from "@perbyte/protocol";

const DOH = "https://cloudflare-dns.com/dns-query";
const cache = new Map<string, { at: number; ips: string[] }>();
const TTL_MS = 60_000;

async function query(host: string, type: "A" | "AAAA"): Promise<string[]> {
  const res = await fetch(`${DOH}?name=${encodeURIComponent(host)}&type=${type}`, { headers: { Accept: "application/dns-json" }, credentials: "omit", cache: "no-store" });
  if (!res.ok) throw new Error(`DNS lookup failed (HTTP ${res.status})`);
  const j = (await res.json()) as { Status: number; Answer?: { type: number; data: string }[] };
  const want = type === "A" ? 1 : 28;
  return (j.Answer ?? []).filter((a) => a.type === want).map((a) => a.data);
}

/** Every address `host` resolves to, or throws if it cannot be resolved. */
export async function resolveHost(host: string): Promise<string[]> {
  const hit = cache.get(host);
  if (hit && Date.now() - hit.at < TTL_MS) return hit.ips;
  const [a, aaaa] = await Promise.all([query(host, "A"), query(host, "AAAA").catch(() => [])]);
  const ips = [...a, ...aaaa];
  if (ips.length === 0) throw new Error(`${host} does not resolve`);
  cache.set(host, { at: Date.now(), ips });
  return ips;
}

/** Null when `host` only resolves to public addresses, otherwise the reason to refuse. */
export async function privateHostReason(host: string, resolve = resolveHost): Promise<string | null> {
  let ips: string[];
  try {
    ips = await resolve(host);
  } catch (err) {
    return `could not resolve ${host}: ${(err as Error).message}`;
  }
  const bad = ips.find((ip) => isPrivateAddress(ip));
  return bad ? `${host} points to a private address (${bad})` : null;
}
