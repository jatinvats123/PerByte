// Composes the gateway: database, tunnel registry, paymaster, buyer metering, top-ups,
// HTTP API (+ WebSocket tunnel on the same port) and the buyer proxy.
// index.ts runs this against a real Fiber node; tests run it against a fake one on port 0.
import type http from "node:http";
import type { AddressInfo } from "node:net";
import { createAdaptorServer } from "@hono/node-server";
import type { FiberClient } from "@perbyte/fiber";
import type { GatewayConfig } from "./config.ts";
import type { Logger } from "./log.ts";
import { openDb, type Db } from "./db/index.ts";
import { Repo } from "./repo.ts";
import { TunnelServer } from "./tunnel/server.ts";
import { createProxyServer } from "./proxy/server.ts";
import { createApi } from "./api/app.ts";
import { Paymaster, type PaymasterOptions } from "./paymaster.ts";
import { BuyerMeter } from "./metering.ts";
import { TopupDesk } from "./topups.ts";

export type GatewayNode = Pick<FiberClient, "nodeInfo" | "listChannels" | "parseInvoice" | "sendPayment" | "getPayment" | "newInvoice" | "getInvoice">;

export interface Gateway {
  config: GatewayConfig;
  db: Db;
  repo: Repo;
  tunnels: TunnelServer;
  paymaster: Paymaster;
  meter: BuyerMeter;
  topups: TopupDesk;
  apiServer: http.Server;
  proxyServer: http.Server;
  apiPort: number;
  proxyPort: number;
  close(): Promise<void>;
}

function listen(server: http.Server, port: number, host: string): Promise<number> {
  return new Promise((resolve, reject) => {
    server.once("error", reject);
    server.listen(port, host, () => {
      server.off("error", reject);
      resolve((server.address() as AddressInfo).port);
    });
  });
}

export async function startGateway(config: GatewayConfig, node: GatewayNode, log: Logger, opts: { paymaster?: PaymasterOptions } = {}): Promise<Gateway> {
  const db = openDb(config.dbPath);
  const repo = new Repo(db);
  const dangling = repo.closeDanglingSessions();
  if (dangling) log.warn({ count: dangling }, "closed sessions left open by a previous run");

  const tunnels = new TunnelServer(repo, config.terms, log.child({ mod: "tunnel" }));
  const paymaster = new Paymaster(node, db, log.child({ mod: "paymaster" }), opts.paymaster);
  tunnels.on("session", (s) => paymaster.watch(s));
  const meter = new BuyerMeter(repo, config.pricing.buyerPricePerMiB, log.child({ mod: "meter" }));
  const topups = new TopupDesk(node, repo, config.fiber.currency, log.child({ mod: "topups" }));

  const api = createApi({ config, repo, tunnels, fiber: node, topups, paymaster, log: log.child({ mod: "api" }) });
  const apiServer = createAdaptorServer({ fetch: api.fetch }) as http.Server;
  tunnels.attach(apiServer, "/tunnel");

  const proxyServer = createProxyServer({
    limits: { maxStreamsPerBuyer: config.proxy.maxStreamsPerBuyer, idleMs: config.proxy.idleMs },
    tls: config.proxy.tls,
    repo,
    tunnels,
    log: log.child({ mod: "proxy" }),
    hooks: {
      admit: (buyer) => meter.admit(buyer),
      opened: ({ buyer, stream, streamRowId }) => meter.track(buyer.id, stream, streamRowId),
    },
  });

  const apiPort = await listen(apiServer, config.api.port, config.api.host);
  const proxyPort = await listen(proxyServer, config.proxy.port, config.proxy.host);

  return {
    config, db, repo, tunnels, paymaster, meter, topups, apiServer, proxyServer, apiPort, proxyPort,
    async close() {
      // Settle in-flight payments while sessions are still up (to deliver the paid hint), then disconnect.
      await paymaster.close();
      tunnels.close();
      topups.close();
      meter.close();
      proxyServer.closeAllConnections?.();
      apiServer.closeAllConnections?.();
      await Promise.all([
        new Promise<void>((r) => proxyServer.close(() => r())),
        new Promise<void>((r) => apiServer.close(() => r())),
      ]);
      db.close();
    },
  };
}
