// Buyer-facing forward proxy. Only HTTP CONNECT (TLS tunnelling) is supported, so the
// gateway and the sharer only ever see destination host:port and byte counts, never content.
//
//   buyer ──CONNECT host:443──► proxy ──tunnel──► sharer agent ──TCP──► host:443
import fs from "node:fs";
import http from "node:http";
import https from "node:https";
import type net from "node:net";
import { checkDestination, DEFAULT_PORTS, type Category } from "@perbyte/protocol";
import type { Repo, BuyerRow } from "../repo.ts";
import type { TunnelServer } from "../tunnel/server.ts";
import type { SharerSession, TunnelStream } from "../tunnel/session.ts";
import type { Logger } from "../log.ts";
import { parseProxyAuthorization } from "./auth.ts";

export interface StreamHooks {
  /** Called before a stream opens; return a reason string to refuse (e.g. empty balance). */
  admit?(buyer: BuyerRow): string | null;
  /** Called once a stream is established, so billing can watch its byte counters. */
  opened?(info: { buyer: BuyerRow; sessionId: string; stream: TunnelStream; host: string; port: number; streamRowId: number }): void;
}

function reply(socket: net.Socket, status: number, text: string, extraHeaders: Record<string, string> = {}) {
  const headers = Object.entries({ "Content-Type": "text/plain", Connection: "close", ...extraHeaders }).map(([k, v]) => `${k}: ${v}\r\n`).join("");
  const body = text + "\n";
  socket.end(`HTTP/1.1 ${status} ${http.STATUS_CODES[status] ?? ""}\r\n${headers}Content-Length: ${Buffer.byteLength(body)}\r\n\r\n${body}`);
}

export interface ProxyLimits {
  maxStreamsPerBuyer: number;
  idleMs: number;
}

/** PEM file paths. Re-read hourly so renewed certificates are picked up without a restart. */
export interface ProxyTls {
  cert: string;
  key: string;
}

export function createProxyServer(deps: { repo: Repo; tunnels: TunnelServer; log: Logger; hooks?: StreamHooks; limits?: Partial<ProxyLimits>; tls?: ProxyTls | null }) {
  const { repo, tunnels, log, hooks = {} } = deps;
  const limits: ProxyLimits = { maxStreamsPerBuyer: 32, idleMs: 300_000, ...deps.limits };
  /** Tunnels open or being opened, per buyer. */
  const active = new Map<string, number>();
  const release = (buyerId: string) => {
    const n = (active.get(buyerId) ?? 1) - 1;
    if (n <= 0) active.delete(buyerId);
    else active.set(buyerId, n);
  };

  const onRequest: http.RequestListener = (_req, res) => {
    res.writeHead(405, { "Content-Type": "text/plain", Allow: "CONNECT" });
    res.end("PerByte proxy supports HTTPS (CONNECT) only.\n");
  };
  const tls = deps.tls;
  const readPem = () => ({ cert: fs.readFileSync(tls!.cert), key: fs.readFileSync(tls!.key) });
  // Same request handling either way: https.Server is an http.Server over TLS sockets.
  const server: http.Server = tls ? https.createServer(readPem(), onRequest) : http.createServer(onRequest);
  if (tls) {
    const reload = setInterval(() => {
      try {
        (server as https.Server).setSecureContext(readPem());
      } catch (err) {
        log.error({ err: (err as Error).message }, "could not reload proxy TLS certificate; keeping the current one");
      }
    }, 3_600_000);
    reload.unref();
    server.on("close", () => clearInterval(reload));
  }

  server.on("connect", async (req: http.IncomingMessage, client: net.Socket, head: Buffer) => {
    client.on("error", () => {});
    const target = req.url ?? "";
    const m = /^([^:\s]+):(\d{1,5})$/.exec(target);
    if (!m) return reply(client, 400, "CONNECT target must be host:port");
    const host = m[1]!.toLowerCase();
    const port = Number(m[2]);

    const creds = parseProxyAuthorization(req.headers["proxy-authorization"]);
    if (!creds) return reply(client, 407, "Proxy authentication required", { "Proxy-Authenticate": 'Basic realm="PerByte"' });
    const buyer = repo.buyerByApiKey(creds.apiKey);
    if (!buyer) return reply(client, 407, "Invalid API key", { "Proxy-Authenticate": 'Basic realm="PerByte"' });
    if (buyer.status !== "approved") return reply(client, 403, `Buyer account is ${buyer.status}`);

    const decision = checkDestination(host, port, { patterns: repo.allowlist(buyer.id), ports: DEFAULT_PORTS });
    if (!decision.allowed) return reply(client, 403, decision.reason);

    const refusal = hooks.admit?.(buyer);
    if (refusal) return reply(client, 402, refusal);

    if ((active.get(buyer.id) ?? 0) >= limits.maxStreamsPerBuyer) {
      return reply(client, 429, `At most ${limits.maxStreamsPerBuyer} connections at once per account`);
    }

    const category = buyer.category as Category;
    const first = tunnels.pick(category, creds.country);
    if (!first) return reply(client, 503, creds.country ? `No sharer available in ${creds.country} right now` : "No sharer available right now");

    active.set(buyer.id, (active.get(buyer.id) ?? 0) + 1);
    // Failover before the first byte: if a sharer refuses or cannot reach the destination, try up to
    // two more in the same country. (An open TLS connection cannot move: its bytes are end to end.)
    let session: SharerSession = first;
    let opened: TunnelStream | null = null;
    let lastError = "";
    const tried = new Set<string>();
    for (let candidate: SharerSession | null = first; candidate && tried.size < 3; candidate = tunnels.pick(category, creds.country, "connect", tried)) {
      tried.add(candidate.pubkey);
      session = candidate;
      try {
        opened = await candidate.openStream({ host, port, category, buyerRef: buyer.id.slice(-8) });
        break;
      } catch (err) {
        lastError = (err as Error).message;
        log.debug({ buyer: buyer.id, host, session: candidate.id, error: lastError }, "sharer could not open the stream; trying another");
        if (client.destroyed) break;
      }
    }
    if (!opened) {
      release(buyer.id);
      return reply(client, 502, lastError || "no sharer could open the connection");
    }
    const stream: TunnelStream = opened;
    if (client.destroyed) {
      release(buyer.id);
      return stream.destroy();
    }

    const streamRowId = repo.openStream({ sessionId: session.id, buyerId: buyer.id, host, port, category, sharerPubkey: session.pubkey, rulebook: session.rulebook?.outPoint ?? null });
    hooks.opened?.({ buyer, sessionId: session.id, stream, host, port, streamRowId });
    log.debug({ buyer: buyer.id, host, port, session: session.id }, "stream opened");

    client.write("HTTP/1.1 200 Connection Established\r\n\r\n");
    if (head.length) stream.write(head);
    client.pipe(stream).pipe(client);

    let finished = false;
    const finish = (reason: string) => {
      if (finished) return;
      finished = true;
      release(buyer.id);
      repo.closeStream(streamRowId, stream.bytesUp, stream.bytesDown, stream.closeReason || reason);
      client.destroy();
      stream.destroy();
    };
    // CONNECT sockets come from an allowHalfOpen server: a buyer FIN only emits "end".
    client.on("end", () => finish("buyer closed"));
    client.on("close", () => finish("buyer closed"));
    client.on("error", () => finish("buyer error"));
    // Idle in both directions: the buyer socket sees reads and writes, so this covers both.
    client.setTimeout(limits.idleMs, () => finish("idle timeout"));
    stream.on("close", () => finish("destination closed"));
    stream.on("error", () => finish("stream error"));
  });

  server.on("clientError", (_err, socket) => socket.destroy());
  return server;
}
