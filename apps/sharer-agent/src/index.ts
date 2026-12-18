import { serve } from "@hono/node-server";
import { FiberClient } from "@perbyte/fiber";
import { loadConfig } from "./config.ts";
import { createLogger } from "./log.ts";
import { AgentStore } from "./store.ts";
import { TunnelClient } from "./tunnel/client.ts";
import { createUiApi } from "./ui/api.ts";

const config = loadConfig();
const log = createLogger(config.logLevel);
const store = new AgentStore(config.dbPath);
const fiber = new FiberClient({ url: config.fiberRpc, name: "sharer-node", timeoutMs: 15_000 });

// The sharer's identity is its Fiber node: payments go to whatever node signs the invoices.
const info = await fiber.nodeInfo().catch((err: Error) => {
  log.fatal({ err: err.message, rpc: config.fiberRpc }, "cannot reach this sharer's Fiber node; start it first (npm run nodes:start)");
  process.exit(1);
});
const pubkey = info.pubkey.replace(/^0x/, "").toLowerCase();

// Keep a connection to the hub (LSP): payment channels only move money while their peers are connected.
// connect_peer is a no-op when already connected, so retrying every few minutes is cheap.
let hubTimer: NodeJS.Timeout | undefined;
if (config.hubAddr) {
  const connectHub = () =>
    fiber.connectPeer({ address: config.hubAddr!, save: true }).catch((err: Error) => log.warn({ err: err.message, hub: config.hubAddr }, "could not reach the hub"));
  await connectHub();
  hubTimer = setInterval(connectHub, 300_000);
  hubTimer.unref();
}
log.info({ pubkey, version: info.version }, "using Fiber node");

// Register once with the gateway; re-register if the node identity changed.
let token = store.get("token");
if (!token || store.get("token_pubkey") !== pubkey) {
  const res = await fetch(`${config.gatewayUrl}/api/sharers/register`, {
    method: "POST",
    headers: { "Content-Type": "application/json" },
    body: JSON.stringify({ fiberPubkey: pubkey, country: config.country }),
  }).catch((err: Error) => {
    log.fatal({ err: err.message, gateway: config.gatewayUrl }, "cannot reach the gateway to register");
    process.exit(1);
  });
  if (!res.ok) {
    log.fatal({ status: res.status, body: await res.text() }, "gateway refused registration");
    process.exit(1);
  }
  token = ((await res.json()) as { token: string }).token;
  store.set("token", token);
  store.set("token_pubkey", pubkey);
  log.info("registered with gateway");
}

function prune() {
  const removed = store.prune(config.retentionDays);
  if (removed.activity || removed.earnings) log.info({ ...removed, retentionDays: config.retentionDays }, "pruned old local history");
}
prune();
const pruneTimer = setInterval(prune, 3_600_000);
pruneTimer.unref();

const lock = info.default_funding_lock_script ? { code_hash: info.default_funding_lock_script.code_hash, hash_type: info.default_funding_lock_script.hash_type, args: info.default_funding_lock_script.args } : undefined;
const tunnel = new TunnelClient(config, { fiberPubkey: pubkey, token, lock }, fiber, store, () => store.settings(config.timezone), log.child({ mod: "tunnel" }));
tunnel.start();

const ui = createUiApi({ config, store, tunnel, fiber, pubkey });
const server = serve({ fetch: ui.fetch, hostname: "127.0.0.1", port: config.ui.port }, (a) => log.info(`sharer control API on http://127.0.0.1:${a.port}`));

let stopping = false;
function shutdown(signal: string) {
  if (stopping) return;
  stopping = true;
  log.info({ signal }, "stopping sharer agent");
  clearInterval(pruneTimer);
  clearInterval(hubTimer);
  tunnel.stop();
  server.close(() => {
    store.db.close();
    process.exit(0);
  });
  setTimeout(() => process.exit(1), 3_000).unref();
}
process.on("SIGINT", () => shutdown("SIGINT"));
process.on("SIGTERM", () => shutdown("SIGTERM"));
