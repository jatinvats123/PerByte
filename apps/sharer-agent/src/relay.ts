// Opens the outbound TCP connection for a buyer stream, after making sure the destination
// is a public internet address. Checking the *resolved* addresses (not just the name) stops
// a buyer from reaching the sharer's router, LAN devices or loopback via a crafted DNS name.
import net from "node:net";
import dns from "node:dns/promises";
import https from "node:https";
import type { IncomingMessage } from "node:http";
import type { LookupFunction } from "node:net";
import { isPrivateAddress, normalizeHost, isIpLiteral, checkFetchUrl } from "@perbyte/protocol";

export class RelayRefused extends Error {
  constructor(message: string) {
    super(message);
    this.name = "RelayRefused";
  }
}

export type Resolver = (host: string) => Promise<{ address: string; family: number }[]>;

const systemResolver: Resolver = (host) => dns.lookup(host, { all: true, verbatim: true });

export async function resolvePublic(host: string, resolver: Resolver = systemResolver): Promise<string> {
  const h = normalizeHost(host);
  if (!h) throw new RelayRefused("invalid host");
  if (isIpLiteral(h)) throw new RelayRefused("IP destinations are not allowed");
  let addrs: { address: string }[];
  try {
    addrs = await resolver(h);
  } catch (err) {
    throw new RelayRefused(`DNS lookup failed for ${h}: ${(err as NodeJS.ErrnoException).code ?? String(err)}`);
  }
  if (addrs.length === 0) throw new RelayRefused(`no addresses for ${h}`);
  // Refuse if ANY address is private: a mixed answer is a rebinding attempt.
  const bad = addrs.find((a) => isPrivateAddress(a.address));
  if (bad) throw new RelayRefused(`${h} resolves to a private address (${bad.address})`);
  return addrs[0]!.address;
}

export function connectTcp(address: string, port: number, timeoutMs = 10_000): Promise<net.Socket> {
  return new Promise((resolve, reject) => {
    const socket = net.connect({ host: address, port });
    const timer = setTimeout(() => { socket.destroy(); reject(new RelayRefused(`connect to ${address}:${port} timed out`)); }, timeoutMs);
    socket.once("connect", () => { clearTimeout(timer); socket.setNoDelay(true); resolve(socket); });
    socket.once("error", (err) => { clearTimeout(timer); reject(new RelayRefused(`connect failed: ${(err as NodeJS.ErrnoException).code ?? err.message}`)); });
  });
}

// ── fetch jobs ───────────────────────────────────────────────────────────────

export interface FetchResult {
  status: number;
  finalUrl: string;
  contentType: string;
  headers: Record<string, string>;
  body: IncomingMessage;
}

/** Fetches one public https URL for a buyer. Redirects are followed by hand so each hop is checked. */
export type Fetcher = (url: string, opts?: { range?: { from: number; ifRange: string } }) => Promise<FetchResult>;

const KEPT_HEADERS = ["content-language", "cache-control", "last-modified", "etag", "server", "vary", "x-cache", "cf-ray", "age", "accept-ranges", "content-range", "content-length", "content-encoding"];
const BROWSER_UA = "Mozilla/5.0 (Windows NT 10.0; Win64; x64) AppleWebKit/537.36 (KHTML, like Gecko) Chrome/131.0 Safari/537.36";

export function makePublicFetcher(resolver: Resolver = systemResolver, timeoutMs = 15_000): Fetcher {
  // Connect only to the address we checked, so DNS cannot change between the check and the connect.
  const lookup: LookupFunction = (hostname, options, cb) => {
    resolvePublic(hostname, resolver).then(
      (address) => {
        const family = address.includes(":") ? 6 : 4;
        if ((options as { all?: boolean }).all) (cb as unknown as (e: null, a: { address: string; family: number }[]) => void)(null, [{ address, family }]);
        else cb(null, address, family);
      },
      (err) => cb(err as NodeJS.ErrnoException, "", 4),
    );
  };
  const once = (url: URL, range?: { from: number; ifRange: string }) => new Promise<IncomingMessage>((resolve, reject) => {
    const req = https.get(url, {
      lookup,
      timeout: timeoutMs,
      headers: {
        "User-Agent": BROWSER_UA, Accept: "text/html,application/xhtml+xml,*/*;q=0.8", "Accept-Encoding": "identity",
        ...(range ? { Range: `bytes=${range.from}-`, "If-Range": range.ifRange } : {}),
      },
    }, resolve);
    req.on("timeout", () => req.destroy(new RelayRefused(`no response from ${url.hostname} in ${timeoutMs} ms`)));
    req.on("error", (err) => reject(err instanceof RelayRefused ? err : new RelayRefused(`fetch failed: ${(err as NodeJS.ErrnoException).code ?? err.message}`)));
  });
  return async (raw, opts) => {
    let current = raw;
    for (let hop = 0; hop <= 5; hop++) {
      const checked = checkFetchUrl(current);
      if (!checked.ok) throw new RelayRefused(checked.reason);
      const res = await once(checked.url, opts?.range);
      const status = res.statusCode ?? 0;
      if (status >= 300 && status < 400 && res.headers.location) {
        res.resume();
        current = new URL(res.headers.location, checked.url).toString();
        continue;
      }
      const headers: Record<string, string> = {};
      for (const h of KEPT_HEADERS) {
        const v = res.headers[h];
        if (typeof v === "string") headers[h] = v.slice(0, 512);
      }
      return { status, finalUrl: checked.url.toString(), contentType: String(res.headers["content-type"] ?? "application/octet-stream").slice(0, 200), headers, body: res };
    }
    throw new RelayRefused("too many redirects");
  };
}
