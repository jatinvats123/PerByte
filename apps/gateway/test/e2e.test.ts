// End to end, in one process: gateway + sharer agent + a buyer, over real sockets
// (HTTP API, WebSocket tunnel, HTTP CONNECT proxy, TCP destination), with Fiber faked.
import { test, after } from "node:test";
import assert from "node:assert/strict";
import net from "node:net";
import tls from "node:tls";
import fs from "node:fs";
import crypto from "node:crypto";
import pino from "pino";
import type { FiberClient } from "@perbyte/fiber";
import { MIB } from "@perbyte/protocol";
import { loadConfig } from "../src/config.ts";
import { startGateway, type Gateway } from "../src/gateway.ts";
import { loadConfig as loadAgentConfig } from "../../sharer-agent/src/config.ts";
import { AgentStore } from "../../sharer-agent/src/store.ts";
import { TunnelClient } from "../../sharer-agent/src/tunnel/client.ts";
import { FakeFiberNetwork } from "./fake-fiber.ts";

const log = pino({ level: process.env.TEST_LOG ?? "silent" });
const ADMIN = "test-admin-token-0123456789";
const cleanups: (() => unknown)[] = [];
after(async () => { for (const c of cleanups.reverse()) await c(); });

async function until<T>(fn: () => T | Promise<T>, label: string, timeoutMs = 10_000): Promise<NonNullable<T>> {
  const end = Date.now() + timeoutMs;
  for (;;) {
    const v = await fn();
    if (v) return v as NonNullable<T>;
    if (Date.now() > end) throw new Error(`timed out waiting for ${label}`);
    await new Promise((r) => setTimeout(r, 20));
  }
}

/** A destination that echoes everything back. */
async function echoServer(): Promise<number> {
  const server = net.createServer((s) => { s.on("error", () => {}); s.pipe(s); });
  await new Promise<void>((r) => server.listen(0, "127.0.0.1", () => r()));
  cleanups.push(() => new Promise((r) => { server.close(r); }));
  return (server.address() as net.AddressInfo).port;
}

async function setup(opts: { failPayments?: boolean; noRouteRpcErrors?: number; staleInvoiceMs?: number; cutoffMs?: number; env?: Record<string, string> } = {}) {
  const fiber = new FakeFiberNetwork();
  fiber.failPayments = opts.failPayments ?? false;
  fiber.noRouteRpcErrors = opts.noRouteRpcErrors ?? 0;
  const gatewayNode = fiber.node("gateway");
  const sharerNode = fiber.node("sharer");
  const config = loadConfig({
    PERBYTE_ENV: "test",
    PERBYTE_API_PORT: "0",
    PERBYTE_PROXY_PORT: "0",
    PERBYTE_DB: ":memory:",
    PERBYTE_CUTOFF_MS: String(opts.cutoffMs ?? 600),
    PERBYTE_PREPAY_TICKS: String(PREPAY),
    PERBYTE_ADMIN_TOKEN: ADMIN,
    ...opts.env,
  });
  const gw: Gateway = await startGateway(config, gatewayNode as unknown as FiberClient, log, { paymaster: { paymentTimeoutMs: 2_000 } });
  cleanups.push(() => gw.close());
  const api = `http://127.0.0.1:${gw.apiPort}`;
  const call = async (method: string, path: string, body?: unknown, auth?: string) => {
    const res = await fetch(api + path, {
      method,
      headers: { "Content-Type": "application/json", ...(auth ? { Authorization: `Bearer ${auth}` } : {}) },
      body: body === undefined ? undefined : JSON.stringify(body),
    });
    return { status: res.status, json: (await res.json()) as any };
  };

  // Sharer: register, then connect the agent. The dialer maps the test domain to the echo server
  // (the real dialer refuses loopback, which is exactly what we would otherwise hit).
  const echoPort = await echoServer();
  const reg = await call("POST", "/api/sharers/register", { fiberPubkey: sharerNode.pubkey, country: "ng" });
  assert.equal(reg.status, 200);
  const agentConfig = loadAgentConfig({ PERBYTE_GATEWAY_URL: api, PERBYTE_AGENT_DB: ":memory:", PERBYTE_COUNTRY: "NG", PERBYTE_TIMEZONE: "UTC",
    PERBYTE_STALE_INVOICE_MS: String(opts.staleInvoiceMs ?? 15_000) });
  const store = new AgentStore(":memory:");
  const tunnel = new TunnelClient(agentConfig, { fiberPubkey: sharerNode.pubkey, token: reg.json.token }, sharerNode as unknown as FiberClient, store,
    () => store.settings("UTC"), log, (host, port) => {
      assert.equal(host, "echo.example");
      assert.equal(port, 443);
      return new Promise((resolve, reject) => {
        const s = net.connect(echoPort, "127.0.0.1", () => resolve(s));
        s.once("error", reject);
      });
    });
  tunnel.start();
  cleanups.push(() => tunnel.stop());
  await until(() => tunnel.state === "connected" && gw.tunnels.list().length === 1, "agent connected");

  // Buyer: sign up, get approved, top up.
  const signup = await call("POST", "/api/buyers", {
    company: "Acme Verification", website: "https://acme.example", contactName: "Test Buyer", contactEmail: "ops@acme.example",
    country: "SG", category: "ad_verification", useCase: "Verifying that our ads render correctly for viewers in Nigeria.", patterns: ["echo.example"],
  });
  assert.equal(signup.status, 201);
  const review = await call("POST", `/api/admin/buyers/${signup.json.id}/review`, { status: "approved" }, ADMIN);
  assert.equal(review.status, 200);
  const apiKey: string = review.json.apiKey;
  assert.match(apiKey, /^pb_test_/);

  return { fiber, gw, tunnel, store, call, apiKey, buyerId: signup.json.id as string };
}

/** Opens a CONNECT tunnel through the gateway proxy; resolves with the socket and status line. */
function connectVia(proxyPort: number, target: string, apiKey: string, user = "buyer", tlsCa?: Buffer): Promise<{ socket: net.Socket; status: number; rest: Buffer }> {
  return new Promise((resolve, reject) => {
    const socket: net.Socket = tlsCa ? tls.connect({ port: proxyPort, host: "127.0.0.1", servername: "localhost", ca: tlsCa }) : net.connect(proxyPort, "127.0.0.1");
    const auth = Buffer.from(`${user}:${apiKey}`).toString("base64");
    socket.once(tlsCa ? "secureConnect" : "connect", () => socket.write(`CONNECT ${target} HTTP/1.1\r\nHost: ${target}\r\nProxy-Authorization: Basic ${auth}\r\n\r\n`));
    let buf = Buffer.alloc(0);
    const onData = (d: Buffer) => {
      buf = Buffer.concat([buf, d]);
      const end = buf.indexOf("\r\n\r\n");
      if (end < 0) return;
      socket.off("data", onData);
      const status = Number(/^HTTP\/1\.1 (\d{3})/.exec(buf.toString("latin1"))?.[1]);
      resolve({ socket, status, rest: buf.subarray(end + 4) });
    };
    socket.on("data", onData);
    socket.once("error", reject);
    socket.once("close", () => reject(new Error("proxy closed the connection before answering")));
  });
}

/** Ticks the gateway pays ahead of traffic in these tests (more than 1, to exercise pipelining). */
const PREPAY = 2;

test("buyer traffic flows through a sharer, every tick is paid, and the buyer is charged", async () => {
  const { gw, tunnel, store, call, apiKey, fiber, buyerId } = await setup();

  // No balance yet: the proxy refuses with 402.
  const broke = await connectVia(gw.proxyPort, "echo.example:443", apiKey);
  assert.equal(broke.status, 402);
  broke.socket.destroy();

  // Not on the allowlist: refused before any sharer is involved.
  const blocked = await connectVia(gw.proxyPort, "elsewhere.example:443", apiKey);
  assert.equal(blocked.status, 403);
  blocked.socket.destroy();

  // Top up 100 CKB via a Fiber invoice paid from the buyer's own wallet.
  const topup = await call("POST", "/api/buyer/topups", { amount: String(100n * 100_000_000n) }, apiKey);
  assert.equal(topup.status, 201);
  fiber.payExternal(topup.json.invoice);
  await until(async () => (await call("GET", "/api/buyer/me", undefined, apiKey)).json.balance === "10000000000", "top-up credited");

  // Push 3 MiB through and expect it echoed back intact.
  const { socket, status, rest } = await connectVia(gw.proxyPort, "echo.example:443", apiKey, "buyer-country-ng");
  assert.equal(status, 200);
  const payload = crypto.randomBytes(3 * MIB);
  const received: Buffer[] = rest.length ? [rest] : [];
  let got = rest.length;
  const done = new Promise<void>((resolve) => socket.on("data", (d: Buffer) => { received.push(d); got += d.length; if (got >= payload.length) resolve(); }));
  socket.write(payload);
  await done;
  assert.ok(Buffer.concat(received).equals(payload), "echoed bytes match");
  socket.destroy();

  // Agent metered 3 MiB each way = 6 MiB = 6 ticks, and the gateway paid each one.
  await until(() => tunnel.session && tunnel.session.ledger.ticksPaid >= 6 && tunnel.session.ledger.outstanding().length <= PREPAY, "ticks paid");
  const s = tunnel.session!;
  assert.equal(s.ledger.bytesServed, 6 * MIB);
  assert.ok(s.ledger.ticksPaid >= 6 && s.ledger.ticksPaid <= 6 + PREPAY, `paid ${s.ledger.ticksPaid} ticks (6 owed + at most ${PREPAY} prepaid)`);
  // The agent can see Paid a moment before the gateway's payment poll records Success.
  await until(() => (gw.db.prepare("SELECT COUNT(*) AS n FROM payouts WHERE status = 'success'").get() as { n: number }).n === s.ledger.ticksPaid,
    "gateway payout rows match ticks the agent saw paid");
  assert.equal(gw.paymaster.stats.failed, 0);
  assert.equal(store.totals().paidTicks, s.ledger.ticksPaid, "agent earnings log matches");
  // A prepaid tick can settle between reads: compare the overview with the agent at the same moment.
  const overview = await until(async () => {
    const o = await call("GET", "/api/admin/overview", undefined, ADMIN);
    return o.json.payouts.paid === s.ledger.ticksPaid ? o : null;
  }, "operator overview counts every paid tick");
  assert.equal(overview.json.payouts.amount, String(BigInt(s.ledger.ticksPaid) * 1_000_000n), "and the CKB paid out");
  assert.equal(overview.json.liquidity.ok, true, "gateway channel balances readable");

  // Buyer charged exactly 6 MiB at the buyer price, once the stream closed and usage flushed.
  await until(() => {
    const row = gw.db.prepare("SELECT COALESCE(SUM(CAST(amount AS INTEGER)), 0) AS c FROM buyer_ledger WHERE buyer_id = ? AND kind = 'usage'").get(buyerId) as { c: number };
    return row.c === -18_000_000;
  }, "buyer usage billed");
  const stream = await until(() => gw.db.prepare("SELECT bytes_up, bytes_down, closed_at FROM streams WHERE buyer_id = ? AND closed_at IS NOT NULL").get(buyerId) as
    { bytes_up: number; bytes_down: number; closed_at: number } | undefined, "stream row closed");
  assert.equal(stream.bytes_up, 3 * MIB);
  assert.equal(stream.bytes_down, 3 * MIB);
  assert.ok(stream.closed_at > 0);

  // The sharer's transparency log shows the destination.
  const activity = store.recentActivity() as { host: string; bytes: number }[];
  assert.equal(activity[0]?.host, "echo.example");
});

test("when payments stop, the sharer cuts service after the credit tick and the cutoff", async () => {
  const { gw, tunnel, call, apiKey, fiber } = await setup({ failPayments: true });
  const topup = await call("POST", "/api/buyer/topups", { amount: String(100n * 100_000_000n) }, apiKey);
  fiber.payExternal(topup.json.invoice);
  await until(async () => (await call("GET", "/api/buyer/me", undefined, apiKey)).json.balance !== "0", "top-up credited");

  const { socket, status } = await connectVia(gw.proxyPort, "echo.example:443", apiKey);
  assert.equal(status, 200);
  let echoed = 0;
  socket.on("data", (d: Buffer) => { echoed += d.length; });
  socket.on("error", () => {});
  const closed = new Promise<number>((resolve) => socket.on("close", () => resolve(Date.now())));
  const writer = setInterval(() => { if (!socket.destroyed) socket.write(crypto.randomBytes(64 * 1024)); }, 5);
  const started = Date.now();
  await closed;
  clearInterval(writer);

  const s = tunnel.session!;
  assert.equal(s.ledger.ticksPaid, 0, "nothing was ever paid");
  assert.ok(s.ledger.bytesServed <= s.ledger.allowanceBytes + 128 * 1024, `served ${s.ledger.bytesServed} bytes on ${s.ledger.allowanceBytes} credit`);
  assert.ok(echoed <= MIB, `buyer got ${echoed} bytes back`);
  assert.ok(Date.now() - started < 8_000, "cut within seconds");
  assert.equal(s.stats().pauseReason, "unpaid");

  // While unpaid, the gateway stops routing to this sharer.
  await until(() => gw.tunnels.list()[0]?.paused, "gateway sees sharer paused");
  const again = await connectVia(gw.proxyPort, "echo.example:443", apiKey);
  assert.equal(again.status, 503);
  again.socket.destroy();
});

test("after a payment outage the sharer re-invoices and service resumes", async () => {
  const { gw, tunnel, call, apiKey, fiber } = await setup({ failPayments: true, staleInvoiceMs: 1_500 });
  const topup = await call("POST", "/api/buyer/topups", { amount: String(100n * 100_000_000n) }, apiKey);
  fiber.payExternal(topup.json.invoice);
  await until(async () => (await call("GET", "/api/buyer/me", undefined, apiKey)).json.balance !== "0", "top-up credited");

  // Use up the credit while payments fail: the stream is cut and the sharer pauses.
  const first = await connectVia(gw.proxyPort, "echo.example:443", apiKey);
  assert.equal(first.status, 200);
  first.socket.on("error", () => {});
  const cut = new Promise((r) => first.socket.on("close", r));
  const writer = setInterval(() => { if (!first.socket.destroyed) first.socket.write(crypto.randomBytes(64 * 1024)); }, 5);
  await cut;
  clearInterval(writer);
  assert.equal(tunnel.session!.ledger.ticksPaid, 0);

  // Routing recovers; the stale invoice is cancelled, re-issued and paid; the sharer resumes.
  fiber.failPayments = false;
  await until(() => tunnel.session!.ledger.ticksPaid >= 1 && !tunnel.session!.stats().paused, "sharer paid and resumed", 20_000);
  await until(() => !gw.tunnels.list()[0]?.paused, "gateway sees sharer available");
  const again = await connectVia(gw.proxyPort, "echo.example:443", apiKey);
  assert.equal(again.status, 200);
  again.socket.destroy();
});

test("a sharer that just reconnected is paid once its route appears", async () => {
  // fnn reports "no path found" as an RPC error until the hub's channel update reaches the gateway node.
  const { gw, tunnel, fiber } = await setup({ noRouteRpcErrors: 4 });
  await until(() => tunnel.session && tunnel.session.ledger.ticksPaid >= PREPAY, "prepaid ticks paid after retries", 20_000);
  assert.equal(fiber.noRouteRpcErrors, 0);
  const failed = gw.db.prepare("SELECT COUNT(*) AS n FROM payouts WHERE status = 'failed'").get() as { n: number };
  assert.equal(failed.n, 0);
});

test("a browser sharer whose hop hint the node refuses is paid through the hub as a trampoline", async () => {
  const { gw, tunnel, call, apiKey, fiber } = await setup();
  const topup = await call("POST", "/api/buyer/topups", { amount: String(100n * 100_000_000n) }, apiKey);
  fiber.payExternal(topup.json.invoice);
  await until(async () => (await call("GET", "/api/buyer/me", undefined, apiKey)).json.balance !== "0", "top-up credited");
  await until(() => tunnel.session && tunnel.session.ledger.ticksPaid >= PREPAY, "prepaid ticks");

  // From now on the sharer sits behind a private hub channel, and fnn's history refuses that hop.
  const session = gw.tunnels.list()[0]!;
  const hub = "02" + "ab".repeat(32);
  session.hopHints = [{ pubkey: hub, channel_outpoint: `0x${"cd".repeat(36)}`, fee_rate: "0x3e8", tlc_expiry_delta: "0x100" } as never];
  fiber.hintPathBlocked = true;
  const before = tunnel.session!.ledger.ticksPaid;
  const conn = await connectVia(gw.proxyPort, "echo.example:443", apiKey);
  assert.equal(conn.status, 200);
  conn.socket.on("data", () => {});
  conn.socket.on("error", () => {});
  conn.socket.write(crypto.randomBytes(3 * MIB));
  await until(() => tunnel.session!.ledger.ticksPaid >= before + 2, "ticks paid by trampoline", 20_000);
  conn.socket.destroy();

  const after = fiber.routes.slice(fiber.routes.indexOf("hint"));
  assert.equal(after[0], "hint");
  assert.ok(after.slice(1).length >= 2 && after.slice(1).every((r) => r === "trampoline"), after.join(","));
  const failed = gw.db.prepare("SELECT COUNT(*) AS n FROM payouts WHERE status = 'failed'").get() as { n: number };
  assert.equal(failed.n, 0);
});

test("a sharer briefly waiting for a tick payment still takes new connections", async () => {
  const { gw, tunnel, call, apiKey, fiber } = await setup({ cutoffMs: 10_000 });
  const topup = await call("POST", "/api/buyer/topups", { amount: String(100n * 100_000_000n) }, apiKey);
  fiber.payExternal(topup.json.invoice);
  await until(async () => (await call("GET", "/api/buyer/me", undefined, apiKey)).json.balance !== "0", "top-up credited");
  await until(() => tunnel.session && tunnel.session.ledger.ticksPaid >= PREPAY, "prepaid ticks");

  // Slow payments down so the sharer runs into its allowance and waits.
  fiber.latencyMs = 1_500;
  const first = await connectVia(gw.proxyPort, "echo.example:443", apiKey);
  assert.equal(first.status, 200);
  first.socket.on("data", () => {});
  first.socket.on("error", () => {});
  first.socket.write(crypto.randomBytes((PREPAY + 2) * MIB));
  await until(() => gw.tunnels.list()[0]?.paused, "sharer waiting for payment");

  // Previously this was a 503. Now the stream is accepted and starts once the payment lands.
  const second = await connectVia(gw.proxyPort, "echo.example:443", apiKey);
  assert.equal(second.status, 200);
  let echoed = 0;
  second.socket.on("data", (d: Buffer) => { echoed += d.length; });
  second.socket.write(Buffer.alloc(4096, 1));
  await until(() => echoed === 4096, "second stream echoes after the payment", 10_000);
  first.socket.destroy();
  second.socket.destroy();
});

test("per-buyer connection cap and idle timeout", async () => {
  const { gw, call, apiKey, fiber } = await setup({ env: { PERBYTE_MAX_STREAMS_PER_BUYER: "2", PERBYTE_STREAM_IDLE_MS: "1000" } });
  const topup = await call("POST", "/api/buyer/topups", { amount: String(100n * 100_000_000n) }, apiKey);
  fiber.payExternal(topup.json.invoice);
  await until(async () => (await call("GET", "/api/buyer/me", undefined, apiKey)).json.balance !== "0", "top-up credited");

  const a = await connectVia(gw.proxyPort, "echo.example:443", apiKey);
  const b = await connectVia(gw.proxyPort, "echo.example:443", apiKey);
  assert.equal(a.status, 200);
  assert.equal(b.status, 200);
  const c = await connectVia(gw.proxyPort, "echo.example:443", apiKey);
  assert.equal(c.status, 429, "third concurrent connection refused");
  c.socket.destroy();

  // An idle tunnel is closed, which frees its slot. Keep `b` busy meanwhile.
  a.socket.on("error", () => {});
  b.socket.on("data", () => {});
  const keepBusy = setInterval(() => b.socket.write("x"), 200);
  const aClosed = Date.now();
  await new Promise((r) => a.socket.on("close", r));
  assert.ok(Date.now() - aClosed < 3_000, "idle tunnel closed");
  assert.ok(!b.socket.destroyed, "active tunnel kept open");
  const d = await connectVia(gw.proxyPort, "echo.example:443", apiKey);
  assert.equal(d.status, 200, "slot freed");
  clearInterval(keepBusy);
  b.socket.destroy();
  d.socket.destroy();
  const row = gw.db.prepare("SELECT close_reason AS r FROM streams WHERE close_reason = 'idle timeout'").get() as { r: string } | undefined;
  assert.equal(row?.r, "idle timeout");
});

test("a buyer can replace a leaked API key; the old one stops working at once", async () => {
  const { gw, call, apiKey, fiber } = await setup();
  const topup = await call("POST", "/api/buyer/topups", { amount: String(100n * 100_000_000n) }, apiKey);
  fiber.payExternal(topup.json.invoice);
  await until(async () => (await call("GET", "/api/buyer/me", undefined, apiKey)).json.balance !== "0", "top-up credited");

  const rotated = await call("POST", "/api/buyer/keys/rotate", undefined, apiKey);
  assert.equal(rotated.status, 200);
  const next = rotated.json.apiKey as string;
  assert.notEqual(next, apiKey);
  assert.equal((await call("GET", "/api/buyer/me", undefined, apiKey)).status, 401, "old key refused by the API");
  assert.equal((await connectVia(gw.proxyPort, "echo.example:443", apiKey)).status, 407, "and by the proxy");
  const me = await call("GET", "/api/buyer/me", undefined, next);
  assert.equal(me.status, 200);
  assert.notEqual(me.json.balance, "0", "balance carried over");
  const ok = await connectVia(gw.proxyPort, "echo.example:443", next);
  assert.equal(ok.status, 200);
  ok.socket.destroy();
  assert.equal((await call("POST", "/api/buyer/keys/rotate", undefined, apiKey)).status, 401, "a revoked key cannot rotate");
});

test("the buyer proxy can run over TLS, and advertises an https:// address", async () => {
  const fixtures = new URL("./fixtures/", import.meta.url);
  const cert = new URL("proxy-test.crt", fixtures).pathname.replace(/^\/([A-Za-z]:)/, "$1");
  const key = new URL("proxy-test.key", fixtures).pathname.replace(/^\/([A-Za-z]:)/, "$1");
  const { gw, call, apiKey, fiber } = await setup({ env: { PERBYTE_PROXY_TLS_CERT: cert, PERBYTE_PROXY_TLS_KEY: key } });
  const topup = await call("POST", "/api/buyer/topups", { amount: String(100n * 100_000_000n) }, apiKey);
  fiber.payExternal(topup.json.invoice);
  await until(async () => (await call("GET", "/api/buyer/me", undefined, apiKey)).json.balance !== "0", "top-up credited");

  const me = await call("GET", "/api/buyer/me", undefined, apiKey);
  assert.equal(me.json.proxy.scheme, "https");
  const ca = fs.readFileSync(cert);
  const { socket, status } = await connectVia(gw.proxyPort, "echo.example:443", apiKey, "buyer", ca);
  assert.equal(status, 200, "CONNECT works inside TLS");
  let echoed = "";
  socket.on("data", (d: Buffer) => { echoed += d.toString(); });
  socket.write("hello over tls");
  await until(() => echoed === "hello over tls", "echo through the TLS proxy");
  socket.destroy();

  // Plain TCP to a TLS proxy never reaches the CONNECT handler.
  const plain = await connectVia(gw.proxyPort, "echo.example:443", apiKey).catch(() => null);
  assert.ok(!plain || plain.status !== 200, "plaintext CONNECT refused");
  plain?.socket.destroy();
});
