import { hexToBytes } from "./hex.ts";

const BASE58_ALPHABET = "123456789ABCDEFGHJKLMNPQRSTUVWXYZabcdefghijkmnopqrstuvwxyz";

export function base58Encode(bytes: Uint8Array): string {
  let zeros = 0;
  while (zeros < bytes.length && bytes[zeros] === 0) zeros++;
  let n = 0n;
  for (const b of bytes) n = (n << 8n) | BigInt(b);
  let out = "";
  while (n > 0n) {
    out = BASE58_ALPHABET[Number(n % 58n)] + out;
    n /= 58n;
  }
  return "1".repeat(zeros) + out;
}

/**
 * Derives the tentacle/libp2p PeerId for a Fiber node from its identity pubkey
 * (33-byte compressed secp256k1, hex): base58(multihash(sha2-256, pubkey)).
 * Needed to build `/ip4/.../tcp/.../p2p/<PeerId>` multiaddrs for `connect_peer`.
 */
export async function peerIdFromPubkey(pubkeyHex: string): Promise<string> {
  const pubkey = hexToBytes(pubkeyHex);
  if (pubkey.length !== 33) throw new TypeError(`peerIdFromPubkey: expected 33-byte compressed pubkey, got ${pubkey.length} bytes`);
  const digest = new Uint8Array(await crypto.subtle.digest("SHA-256", pubkey));
  const multihash = new Uint8Array(2 + digest.length);
  multihash[0] = 0x12; // sha2-256
  multihash[1] = 0x20; // 32-byte digest
  multihash.set(digest, 2);
  return base58Encode(multihash);
}

/** Builds a dialable multiaddr for a node listening on TCP (or WebSocket with `ws: true`). */
export async function nodeMultiaddr(host: string, port: number, pubkeyHex: string, opts: { ws?: boolean } = {}): Promise<string> {
  const proto = /^\d+\.\d+\.\d+\.\d+$/.test(host) ? "ip4" : "dns4";
  return `/${proto}/${host}/tcp/${port}${opts.ws ? "/ws" : ""}/p2p/${await peerIdFromPubkey(pubkeyHex)}`;
}
