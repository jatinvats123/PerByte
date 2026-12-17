// Parses buyer proxy credentials.
//
//   Proxy-Authorization: Basic base64("<username>:<api key>")
//
// The username carries routing options, Bright-Data style:
//   "buyer"                 any sharer
//   "buyer-country-ng"      only sharers in Nigeria (ISO 3166-1 alpha-2, case-insensitive)

export interface ProxyCredentials {
  apiKey: string;
  country?: string;
}

export function parseProxyAuthorization(header: string | undefined): ProxyCredentials | null {
  if (!header) return null;
  const [scheme, encoded] = header.trim().split(/\s+/, 2);
  if (!scheme || scheme.toLowerCase() !== "basic" || !encoded) return null;
  let decoded: string;
  try {
    decoded = Buffer.from(encoded, "base64").toString("utf8");
  } catch {
    return null;
  }
  const sep = decoded.indexOf(":");
  if (sep < 0) return null;
  const username = decoded.slice(0, sep);
  const apiKey = decoded.slice(sep + 1);
  if (!apiKey) return null;
  const creds: ProxyCredentials = { apiKey };
  const m = /(?:^|-)country-([a-z]{2})(?:-|$)/i.exec(username);
  if (m) creds.country = m[1]!.toUpperCase();
  return creds;
}
