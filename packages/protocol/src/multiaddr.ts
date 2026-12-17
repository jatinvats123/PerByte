// Fiber peer addresses (multiaddrs) as typed into environment variables.

/** A dialable Fiber peer address, e.g. /ip4/<host>/tcp/<port>/p2p/<peer id> (also ip6, dns4, dns6, /ws). */
export const PEER_ADDR_RE = /^\/(ip4|ip6|dns4|dns6|dns)\/[^/]+\/tcp\/\d+(\/ws)?\/p2p\/\w+$/;

/**
 * Undoes Git Bash (MSYS) path conversion, which turns `/ip4/1.2.3.4/...` in an environment
 * variable into `C:/Program Files/Git/ip4/1.2.3.4/...` before Node ever sees it. Windows sharers
 * pasting a setup command into Git Bash would otherwise get a confusing validation error.
 */
export function normalizePeerAddr(value: string): string {
  const m = /^[A-Za-z]:[\\/].*?([\\/](?:ip4|ip6|dns4|dns6|dns)[\\/].*)$/.exec(value.trim());
  return (m ? m[1]! : value.trim()).replace(/\\/g, "/");
}
