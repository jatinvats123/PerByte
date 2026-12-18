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
import { ExitVerifier } from "./exit.ts";
import { LiquidityDesk, DEFAULT_LIQUIDITY, type HubNode, type Sponsor } from "./liquidity.ts";
import { LocalView, DEFAULT_SANDBOX_HOSTS } from "./localview.ts";
import { loadSponsor } from "./sponsor.ts";

export type GatewayNode = Pick<FiberClient, "nodeInfo" | "listChannels" | "parseInvoice" | "sendPayment" | "getPayment" | "newInvoice" | "getInvoice">;

export interface Gateway {
  config: GatewayConfig;
  db: Db;
  repo: Repo;
  tunnels: TunnelServer;
  paymaster: Paymaster;
  meter: BuyerMeter;
  topups: TopupDesk;
  localview: LocalView;
  liquidity: LiquidityDesk | null;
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

export interface GatewayExtras {
  paymaster?: PaymasterOptions;
  /** The hub's Fiber node, for opening channels to browser sharers. */
  hub?: HubNode;
  sponsor?: Sponsor | null;
  exitLookup?: typeof fetch;
  liquidity?: Partial<typeof DEFAULT_LIQUIDITY>;
  localviewSettleMs?: number;
}

export async function startGateway(config: GatewayConfig, node: GatewayNode, log: Logger, opts: GatewayExtras = {}): Promise<Gateway> {
  const db = openDb(config.dbPath);
  const repo = new Repo(db);
  const dangling = repo.closeDanglingSessions();
  if (dangling) log.warn({ count: dangling }, "closed sessions left open by a previous run");

  const tunnels = new TunnelServer(repo, config.terms, log.child({ mod: "tunnel" }), { trustProxy: config.trustProxy });
  const paymaster = new Paymaster(node, db, log.child({ mod: "paymaster" }), opts.paymaster);
  tunnels.on("session", (s) => paymaster.watch(s));

  // Where each sharer really exits, so routing and LocalView use checked countries.
  const exits = new ExitVerifier(config.geoipUrl, log.child({ mod: "exit" }), opts.exitLookup, opts.exitLookup !== undefined);
  tunnels.on("session", (s) => {
    void exits.lookup(s.info.remoteIp).then((info) => {
      s.exit = info;
      if (info.verified && info.country !== s.declaredCountry) {
        log.info({ sharer: s.pubkey.slice(0, 12), declared: s.declaredCountry, exit: info.country }, "sharer exits from a different country than declared; routing by the exit");
      }
    });
  });

  let sponsor = opts.sponsor ?? null;
  if (sponsor === null && opts.sponsor === undefined && config.liquidity.sponsorKeyFile) {
    sponsor = loadSponsor(config.liquidity.sponsorKeyFile, config.liquidity.ckbRpc);
  }
  const liquidity = opts.hub
    ? new LiquidityDesk(opts.hub, repo, log.child({ mod: "liquidity" }), {
      ...DEFAULT_LIQUIDITY,
      fundingShannons: config.liquidity.fundingShannons,
      feePpm: config.liquidity.feePpm,
      sponsorShannons: sponsor ? config.liquidity.sponsorShannons : 0n,
      sponsorDailyCap: config.liquidity.sponsorDailyCap,
      hubAddr: config.hub.wssAddr,
      ...opts.liquidity,
    }, sponsor, BigInt(config.terms.pricePerTick) * 4n)
    : null;
  if (liquidity) tunnels.on("session", (s) => liquidity.attach(s));
  const meter = new BuyerMeter(repo, config.pricing.buyerPricePerMiB, log.child({ mod: "meter" }));
  const topups = new TopupDesk(node, repo, config.fiber.currency, log.child({ mod: "topups" }));

  const localview = new LocalView(repo, tunnels, meter, log.child({ mod: "localview" }), {
    maxBytes: config.localview.maxBytes,
    buyerPricePerMiB: config.pricing.buyerPricePerMiB,
    sharerPricePerMiB: config.pricing.sharerPricePerMiB,
    sandboxFetchesPerDay: config.localview.sandboxFetchesPerDay,
    sandboxBytesPerDay: config.localview.sandboxBytesPerDay,
    sandboxHosts: DEFAULT_SANDBOX_HOSTS,
    settleWaitMs: opts.localviewSettleMs ?? 3_000,
  });

  const api = createApi({ config, repo, tunnels, fiber: node, topups, paymaster, localview, log: log.child({ mod: "api" }) });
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
    config, db, repo, tunnels, paymaster, meter, topups, localview, liquidity, apiServer, proxyServer, apiPort, proxyPort,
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
