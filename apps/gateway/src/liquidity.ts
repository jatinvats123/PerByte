// Gives each new browser sharer a way to get paid, with no setup on their side.
//
// A sharer is paid over a channel from the hub to its node. A desktop sharer opens that channel
// with the setup script; a browser sharer cannot be asked to. So when one connects, the desk:
//   1. waits until the sharer's node is connected to the hub (the extension dials the hub over wss),
//   2. optionally sends the node a small on-chain deposit (testnet sponsorship): fnn makes the side
//      that accepts a channel lock about 100 CKB of its own for its closing output,
//   3. has the hub open a private channel to the node and waits until it is ready,
//   4. records route hints, since the network graph never learns of a private channel.
// Until step 3 finishes the session's liquidity is not "ready", so no buyer traffic is routed to it:
// the gateway would have no way to pay for it.
import type { Channel, FiberClient, HopHint, OutPoint } from "@perbyte/fiber";
import { isChannelClosed, isChannelReady, sleep, toHex, waitForChannelReady } from "@perbyte/fiber";
import type { LockScript } from "@perbyte/protocol";
import type { Repo } from "./repo.ts";
import type { SharerSession } from "./tunnel/session.ts";
import type { Logger } from "./log.ts";

export type HubNode = Pick<FiberClient, "nodeInfo" | "listPeers" | "listChannels" | "openChannel">;

/** Sends testnet CKB on chain (see sponsor.ts). */
export interface Sponsor {
  send(lock: LockScript, shannons: bigint): Promise<string>;
  waitCommitted(txHash: string, timeoutMs: number): Promise<void>;
}

export interface LiquidityOptions {
  /** What the hub puts into each new channel, in shannons. */
  fundingShannons: bigint;
  /** Hub forwarding fee on payments to the sharer, parts per million: the operator's cut. */
  feePpm: number;
  /** Deposit sent to a new node that has no CKB, in shannons. 0 turns sponsorship off. */
  sponsorShannons: bigint;
  /** Most sponsorships per rolling 24 h. */
  sponsorDailyCap: number;
  /** How long to wait for the sharer's node to connect to the hub. */
  peerWaitMs: number;
  /** How long a channel may take to become ready. */
  readyWaitMs: number;
  /** Address shown to a sharer whose node has not connected. */
  hubAddr: string | null;
  /** Polling interval (tests shorten it). */
  pollMs: number;
}

export const DEFAULT_LIQUIDITY: LiquidityOptions = {
  fundingShannons: 500n * 100_000_000n,
  feePpm: 1000,
  sponsorShannons: 0n,
  sponsorDailyCap: 20,
  peerWaitMs: 120_000,
  readyWaitMs: 10 * 60_000,
  hubAddr: null,
  pollMs: 2_000,
};

/** An outpoint as fnn's RPC takes it in hop hints: 0x + 32-byte tx hash + u32 index, little-endian. */
export const outpointHex = (o: Channel["channel_outpoint"]): `0x${string}` | null => {
  if (!o) return null;
  if (typeof o === "string") return o as `0x${string}`;
  const idx = Buffer.alloc(4);
  idx.writeUInt32LE(Number(BigInt((o as OutPoint).index)));
  return `0x${(o as OutPoint).tx_hash.slice(2)}${idx.toString("hex")}`;
};

const outpointTx = (o: Channel["channel_outpoint"]): string | null => {
  if (!o) return null;
  if (typeof o === "string") return o.length >= 66 ? o.slice(0, 66) : null;
  return (o as OutPoint).tx_hash ?? null;
};

const PEER_NOT_INITIALISED = /feature not found|waiting for peer to send Init/i;

export class LiquidityDesk {
  private hubPubkey: string | null = null;
  /** Channel opens spend the hub's on-chain cells, so they run one at a time. */
  private openQueue: Promise<unknown> = Promise.resolve();
  /** Channel setup in progress, by sharer pubkey. */
  private readonly running = new Map<string, Promise<void>>();

  constructor(
    private readonly hub: HubNode,
    private readonly repo: Repo,
    private readonly log: Logger,
    private readonly opts: LiquidityOptions,
    private readonly sponsor: Sponsor | null,
    private readonly minLocalShannons: bigint,
  ) {}

  /** Called for every new sharer session. Desktop agents keep the channels they set up themselves. */
  attach(session: SharerSession) {
    if (session.info.client !== "browser") return;
    session.liquidity = "checking";
    const busy = this.running.get(session.pubkey);
    if (busy) {
      // A reconnect while an earlier session's setup is still running: once that finishes (its
      // channel ready, or given up), set up this session, which finds the channel if there is one.
      void busy.then(() => { if (!session.closed) this.attach(session); });
      return;
    }
    const job = this.run(session)
      .catch((err: Error) => {
        this.log.warn({ sharer: session.pubkey.slice(0, 12), err: err.message }, "could not set up a channel for the sharer");
        this.repo.upsertHubChannel({ pubkey: session.pubkey, fundingTx: null, amount: this.opts.fundingShannons, state: "failed", detail: err.message });
        if (!session.closed) session.setLiquidity("failed", { detail: err.message.slice(0, 300) });
      })
      .finally(() => this.running.delete(session.pubkey));
    this.running.set(session.pubkey, job);
  }

  async hubKey(): Promise<string> {
    this.hubPubkey ??= (await this.hub.nodeInfo()).pubkey;
    return this.hubPubkey;
  }

  /** The hub's ready channel to `pubkey` with enough outbound balance to pay it, if any. */
  private async usable(pubkey: string): Promise<Channel | null> {
    const chans = await this.hub.listChannels({ pubkey });
    return chans.find((c) => !c.is_acceptor && isChannelReady(c) && BigInt(c.local_balance) >= this.minLocalShannons) ?? null;
  }

  private async ready(session: SharerSession, ch: Channel) {
    const hubPubkey = await this.hubKey();
    const outpoint = outpointHex(ch.channel_outpoint);
    if (outpoint) {
      const hint: HopHint = { pubkey: hubPubkey, channel_outpoint: outpoint, fee_rate: ch.tlc_fee_proportional_millionths, tlc_expiry_delta: ch.tlc_expiry_delta };
      session.hopHints = [hint];
    }
    const fundingTx = outpointTx(ch.channel_outpoint);
    this.repo.upsertHubChannel({ pubkey: session.pubkey, fundingTx, amount: BigInt(ch.local_balance) + BigInt(ch.remote_balance), state: "ready" });
    if (!session.closed) session.setLiquidity("ready", fundingTx ? { fundingTx } : {});
    this.log.info({ sharer: session.pubkey.slice(0, 12), fundingTx }, "sharer channel ready");
  }

  private async run(session: SharerSession) {
    const log = this.log.child({ sharer: session.pubkey.slice(0, 12) });
    session.setLiquidity("checking");

    const existing = await this.usable(session.pubkey);
    if (existing) return this.ready(session, existing);

    // 1. Peer connection (the extension dials the hub's wss address right after it starts).
    const peerDeadline = Date.now() + this.opts.peerWaitMs;
    let told = false;
    for (;;) {
      if (session.closed) return;
      const peers = await this.hub.listPeers();
      if (peers.some((p) => p.pubkey === session.pubkey)) break;
      if (Date.now() > peerDeadline) throw new Error("the sharer's Fiber node never connected to the hub");
      if (!told) {
        session.setLiquidity("waiting_peer", { detail: this.opts.hubAddr ? `connect to the hub at ${this.opts.hubAddr}` : "waiting for your node to connect to the hub" });
        told = true;
      }
      await sleep(this.opts.pollMs);
    }

    // A channel may already be on its way (a reconnect while it was opening).
    const pending = (await this.hub.listChannels({ pubkey: session.pubkey })).find((c) => !c.is_acceptor && !isChannelClosed(c) && !isChannelReady(c));
    if (!pending) {
      // 2. Deposit, once per node.
      await this.maybeSponsor(session, log);
      if (session.closed) return;
      // 3. Open.
      session.setLiquidity("opening", { detail: `hub is funding a ${Number(this.opts.fundingShannons / 100_000_000n)} CKB channel` });
      await (this.openQueue = this.openQueue.catch(() => {}).then(async () => {
        let opened: { temporary_channel_id: string } | undefined;
        // A peer is listed as soon as it connects, but fnn refuses to open a channel until the
        // peer's Init message has arrived ("feature not found, waiting for peer to send Init message").
        for (let attempt = 1; !opened; attempt++) {
          if (session.closed) return;
          try {
            opened = await this.hub.openChannel({
              pubkey: session.pubkey,
              funding_amount: toHex(this.opts.fundingShannons),
              public: false,
              tlc_fee_proportional_millionths: toHex(this.opts.feePpm),
            });
          } catch (err) {
            if (!PEER_NOT_INITIALISED.test((err as Error).message) || attempt >= 10) throw err;
            await sleep(this.opts.pollMs);
          }
        }
        const { temporary_channel_id } = opened;
        log.info({ temporary_channel_id }, "hub opening channel to sharer");
        this.repo.upsertHubChannel({ pubkey: session.pubkey, fundingTx: null, amount: this.opts.fundingShannons, state: "opening" });
      }));
    } else {
      session.setLiquidity("opening", { detail: "channel funding is confirming" });
    }
    if (session.closed) return;
    const ch = await waitForChannelReady(this.hub as FiberClient, session.pubkey, {
      filter: (c) => !c.is_acceptor,
      timeoutMs: this.opts.readyWaitMs,
      intervalMs: this.opts.pollMs,
    });
    await this.ready(session, ch);
  }

  private async maybeSponsor(session: SharerSession, log: Logger) {
    const lock = session.info.wallet?.lock;
    if (!this.sponsor || this.opts.sponsorShannons === 0n || !lock) return;
    const done = this.repo.sponsorshipsFor(session.pubkey).find((s) => s.status !== "failed");
    if (done) return;
    const day = this.repo.sponsoredSince(Date.now() - 86_400_000);
    if (day.count >= this.opts.sponsorDailyCap) {
      log.warn({ cap: this.opts.sponsorDailyCap }, "daily sponsorship cap reached; the sharer must fund its own deposit");
      return;
    }
    session.setLiquidity("sponsoring", { detail: `sending ${Number(this.opts.sponsorShannons / 100_000_000n)} testnet CKB for your channel deposit` });
    let id = -1;
    try {
      const tx = await this.sponsor.send(lock, this.opts.sponsorShannons);
      id = this.repo.recordSponsorship({ pubkey: session.pubkey, lockArgs: lock.args, amount: this.opts.sponsorShannons, txHash: tx, status: "sent" });
      session.setLiquidity("sponsoring", { detail: "deposit sent, waiting for the block", sponsorTx: tx });
      await this.sponsor.waitCommitted(tx, 180_000);
      this.repo.updateSponsorship(id, "committed");
      log.info({ tx }, "sponsored sharer deposit");
      // Give the sharer node's cell indexer a moment to see the new cell before the hub's request lands.
      await sleep(Math.min(8_000, this.opts.pollMs * 4));
    } catch (err) {
      if (id >= 0) this.repo.updateSponsorship(id, "failed", (err as Error).message);
      else this.repo.recordSponsorship({ pubkey: session.pubkey, lockArgs: lock.args, amount: this.opts.sponsorShannons, txHash: null, status: "failed", error: (err as Error).message });
      throw new Error(`sponsored deposit failed: ${(err as Error).message}`);
    }
  }
}
