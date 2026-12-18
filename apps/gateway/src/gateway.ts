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
import { Reliability } from "./reliability.ts";
import { Paymaster, type PaymasterOptions } from "./paymaster.ts";
import { BuyerMeter } from "./metering.ts";
import { TopupDesk } from "./topups.ts";
import { ExitVerifier } from "./exit.ts";
import { LiquidityDesk, DEFAULT_LIQUIDITY, type HubNode, type Sponsor } from "./liquidity.ts";
import { LocalView, DEFAULT_SANDBOX_HOSTS } from "./localview.ts";
import { loadOperatorWallet } from "./sponsor.ts";
import { chainRulebookFinder, makeClient, type AnchorWriter, type RulebookFinder } from "./chain.ts";
import { RulebookDesk } from "./rulebooks.ts";
import { ReceiptBook } from "./receipts.ts";
import { OrderDesk, type AcceptCapableHub } from "./orders.ts";

export type GatewayNode = Pick<FiberClient, "nodeInfo" | "listChannels" | "parseInvoice" | "sendPayment" | "getPayment" | "newInvoice" | "getInvoice" | "settleInvoice" | "cancelInvoice">;

export interface Gateway {
  config: GatewayConfig;
  db: Db;
  repo: Repo;
  tunnels: TunnelServer;
  paymaster: Paymaster;
  meter: BuyerMeter;
  topups: TopupDesk;
  localview: LocalView;
  orders: OrderDesk | null;
  liquidity: LiquidityDesk | null;
  rulebooks: RulebookDesk | null;
  receipts: ReceiptBook;
  reliability: Reliability;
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
  hub?: AcceptCapableHub;
  sponsor?: Sponsor | null;
  exitLookup?: typeof fetch;
  /** Where rulebook cells are read; null turns rulebooks off. Default: CKB testnet when enabled in config. */
  rulebookFinder?: RulebookFinder | null;
  rulebookRefreshMs?: number;
  /** Where receipt roots are anchored; null = never. Default: the operator wallet, if configured. */
  anchorWriter?: AnchorWriter | null;
  backfillEveryMs?: number;
  liquidity?: Partial<typeof DEFAULT_LIQUIDITY>;
  localviewSettleMs?: number;
  orderSweepIntervalMs?: number;
  orderInvoiceExpiryS?: number;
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

  const wallet = config.liquidity.sponsorKeyFile && (opts.sponsor === undefined || opts.anchorWriter === undefined)
    ? loadOperatorWallet(config.liquidity.sponsorKeyFile, config.liquidity.ckbRpc)
    : null;
  const sponsor = opts.sponsor !== undefined ? opts.sponsor : (wallet?.sponsor ?? null);
  const anchorWriter = opts.anchorWriter !== undefined ? opts.anchorWriter : (wallet?.anchors ?? null);

  // Sharers' on-chain rulebooks: read from CKB and enforced on every stream.
  const finder = opts.rulebookFinder !== undefined ? opts.rulebookFinder : (config.ledger.rulebooks ? chainRulebookFinder(makeClient(config.liquidity.ckbRpc)) : null);
  const rulebooks = finder ? new RulebookDesk(finder, repo, log.child({ mod: "rulebooks" }), opts.rulebookRefreshMs) : null;
  if (rulebooks) tunnels.on("session", (s) => rulebooks.attach(s));

  // Public receipts: preimages for every payout, daily Merkle roots anchored on CKB.
  const receipts = new ReceiptBook(repo, node, anchorWriter, log.child({ mod: "receipts" }), { anchorEveryMs: config.ledger.anchorEveryMs, backfillEveryMs: opts.backfillEveryMs });
  receipts.start();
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

  // Non-custodial buyer wallet + per-MiB hold-invoice orders (gated behind PERBYTE_BUYER_WALLET).
  const orders = config.buyerWallet.enabled
    ? new OrderDesk(node, repo, tunnels, localview, log.child({ mod: "orders" }), {
      buyerPricePerMiB: config.pricing.buyerPricePerMiB,
      maxBytes: config.localview.maxBytes,
      currency: config.fiber.currency,
      ordersPerHour: config.buyerWallet.ordersPerHour,
      sweepAfterMs: config.buyerWallet.sweepAfterMs,
      invoiceExpiryS: opts.orderInvoiceExpiryS,
      sweepIntervalMs: opts.orderSweepIntervalMs,
      fundShannons: config.buyerWallet.fundShannons,
      fundDailyCap: config.buyerWallet.dailyCap,
    }, opts.hub ?? null, sponsor)
    : null;
  orders?.start();

  let cachedHubPubkey: string | null = null;
  const hubPubkey = async (): Promise<string | null> => {
    if (cachedHubPubkey) return cachedHubPubkey;
    if (!opts.hub) return null;
    try {
      cachedHubPubkey = (await opts.hub.nodeInfo()).pubkey;
      return cachedHubPubkey;
    } catch {
      return null;
    }
  };

  // Route buyers to the sharers that stay up, finish streams and get paid (see reliability.ts).
  const reliability = new Reliability(repo);
  tunnels.scoreOf = (pubkey) => reliability.score(pubkey);
  const api = createApi({ config, repo, tunnels, fiber: node, topups, paymaster, localview, orders: orders ?? undefined, hubPubkey, receipts, reliability, log: log.child({ mod: "api" }) });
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
    config, db, repo, tunnels, paymaster, meter, topups, localview, orders, liquidity, rulebooks, receipts, reliability, apiServer, proxyServer, apiPort, proxyPort,
    async close() {
      orders?.stop();
      receipts.stop();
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
