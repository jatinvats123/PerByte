import { FiberClient } from "@perbyte/fiber";
import { loadConfig } from "./config.ts";
import { createLogger } from "./log.ts";
import { startGateway } from "./gateway.ts";

const config = loadConfig();
const log = createLogger(config.logLevel);
const fiber = new FiberClient({ url: config.fiber.rpc, name: "gateway-node", timeoutMs: 15_000 });

try {
  const info = await fiber.nodeInfo();
  log.info({ pubkey: info.pubkey, version: info.version, rpc: config.fiber.rpc }, "connected to gateway Fiber node");
} catch (err) {
  log.error({ err: (err as Error).message, rpc: config.fiber.rpc }, "gateway Fiber node unreachable; payouts and top-ups fail until it is up");
}

// Payments only route while the gateway's node is connected to the hub. connect_peer is a no-op
// when already connected, so re-asking every few minutes is cheap and heals restarts on either side.
let hubTimer: NodeJS.Timeout | undefined;
if (config.hub.addr) {
  const connectHub = () =>
    fiber.connectPeer({ address: config.hub.addr!, save: true }).catch((err: Error) => log.warn({ err: err.message, hub: config.hub.addr }, "could not reach the hub"));
  await connectHub();
  hubTimer = setInterval(connectHub, 300_000);
  hubTimer.unref();
}

// With the hub's RPC configured, the gateway opens channels to browser sharers as they connect.
const hub = config.hub.rpc ? new FiberClient({ url: config.hub.rpc, name: "hub-node", timeoutMs: 30_000 }) : undefined;
const gw = await startGateway(config, fiber, log, { hub });
log.info(`API + sharer tunnel on http://${config.api.host}:${gw.apiPort} (ws /tunnel)`);
log.info(`buyer proxy on ${config.proxy.host}:${gw.proxyPort}`);

let stopping = false;
async function shutdown(signal: string) {
  if (stopping) return;
  stopping = true;
  log.info({ signal }, "shutting down");
  setTimeout(() => process.exit(1), 5_000).unref();
  clearInterval(hubTimer);
  await gw.close();
  process.exit(0);
}
process.on("SIGINT", () => void shutdown("SIGINT"));
process.on("SIGTERM", () => void shutdown("SIGTERM"));
