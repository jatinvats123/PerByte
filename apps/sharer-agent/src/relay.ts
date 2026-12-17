// Opens the outbound TCP connection for a buyer stream, after making sure the destination
// is a public internet address. Checking the *resolved* addresses (not just the name) stops
// a buyer from reaching the sharer's router, LAN devices or loopback via a crafted DNS name.
import net from "node:net";
import dns from "node:dns/promises";
import { isPrivateAddress, normalizeHost, isIpLiteral } from "@perbyte/protocol";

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
