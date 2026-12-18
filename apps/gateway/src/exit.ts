// Finds out where a sharer's traffic really exits: the country and network of the public IP its
// tunnel connects from. Sharers declare a country, but routing and the website use this instead,
// so a buyer who asks for India gets an Indian home connection, not a claim.
//
// Lookup: GET {PERBYTE_GEOIP_URL with {ip} replaced}, expecting ipinfo.io-style JSON
// ({ country: "IN", org: "AS24560 Bharti Airtel Ltd.", city: "Delhi" }). Results are cached per IP.
import { isPrivateAddress } from "@perbyte/protocol";
import type { ExitInfo } from "./tunnel/session.ts";
import type { Logger } from "./log.ts";

const CACHE_MS = 6 * 3_600_000;

export class ExitVerifier {
  private readonly cache = new Map<string, { at: number; info: ExitInfo }>();

  /** `lookupPrivate`: also look up loopback/LAN addresses (tests inject a fake lookup and connect over loopback). */
  constructor(private readonly urlTemplate: string | null, private readonly log: Logger, private readonly fetchImpl: typeof fetch = fetch, private readonly lookupPrivate = false) {}

  async lookup(ip: string): Promise<ExitInfo> {
    const unverified: ExitInfo = { ip, country: null, org: null, city: null, verified: false };
    if (!this.urlTemplate || !/^[0-9a-fA-F.:]+$/.test(ip) || (isPrivateAddress(ip) && !this.lookupPrivate)) return unverified;
    const hit = this.cache.get(ip);
    if (hit && Date.now() - hit.at < CACHE_MS) return hit.info;
    try {
      const res = await this.fetchImpl(this.urlTemplate.replace("{ip}", encodeURIComponent(ip)), {
        headers: { Accept: "application/json" },
        signal: AbortSignal.timeout(5_000),
      });
      if (!res.ok) throw new Error(`HTTP ${res.status}`);
      const j = (await res.json()) as { country?: unknown; org?: unknown; city?: unknown; bogon?: unknown };
      const country = typeof j.country === "string" && /^[A-Z]{2}$/.test(j.country) ? j.country : null;
      const info: ExitInfo = {
        ip,
        country,
        org: typeof j.org === "string" ? j.org.slice(0, 120) : null,
        city: typeof j.city === "string" ? j.city.slice(0, 80) : null,
        verified: country !== null,
      };
      this.cache.set(ip, { at: Date.now(), info });
      return info;
    } catch (err) {
      this.log.warn({ err: (err as Error).message }, "exit lookup failed; using the sharer's declared country");
      return unverified;
    }
  }
}

/** Shows an IP without giving away the sharer's full address: 103.21.x.x / 2401:4900:x. */
export function maskIp(ip: string): string {
  if (ip.includes(".")) return ip.split(".").slice(0, 2).join(".") + ".x.x";
  if (ip.includes(":")) return ip.split(":").slice(0, 2).join(":") + ":x";
  return "?";
}

/** "AS24560 Bharti Airtel Ltd." → "Bharti Airtel Ltd." */
export function networkName(org: string | null): string | null {
  return org ? org.replace(/^AS\d+\s+/, "") : null;
}
