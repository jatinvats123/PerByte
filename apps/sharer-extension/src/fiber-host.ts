// Runs the Fiber node inside the extension (fiber-js, WASM) and keeps it connected to the hub.
import { Fiber } from "@nervosnetwork/fiber-js";
import { ccc } from "@ckb-ccc/core";
import { RULEBOOK_MAGIC_HEX } from "@perbyte/protocol/rulebook";

const hexToBytes = (h: string) => Uint8Array.from(h.replace(/^0x/, "").match(/../g)!.map((b) => parseInt(b, 16)));
const bytesToHex = (b: Uint8Array) => Array.from(b, (x) => x.toString(16).padStart(2, "0")).join("");
export const randomKey = () => bytesToHex(crypto.getRandomValues(new Uint8Array(32)));
export const toHex = (n: bigint | number) => "0x" + BigInt(n).toString(16);

export interface Keys { fiberKey: string; ckbKey: string }

export interface ChannelView {
  channel_id: string;
  pubkey: string;
  is_acceptor: boolean;
  state: { state_name: string };
  local_balance: string;
  remote_balance: string;
  channel_outpoint?: unknown;
}

export class FiberHost {
  readonly fiber = new Fiber();
  pubkey = "";
  address = "";
  lock: { code_hash: string; hash_type: "type" | "data" | "data1" | "data2"; args: string } | null = null;
  private readonly client: ccc.Client;

  constructor(private readonly keys: Keys, private readonly ckbRpc: string, private readonly log: (s: string) => void) {
    this.client = new ccc.ClientPublicTestnet({ url: ckbRpc });
  }

  async start() {
    const signer = new ccc.SignerCkbPrivateKey(this.client, "0x" + this.keys.ckbKey);
    const addr = await signer.getRecommendedAddressObj();
    this.address = addr.toString();
    this.lock = { code_hash: addr.script.codeHash, hash_type: addr.script.hashType as "type", args: addr.script.args };
    const config = this.fiber.getDefaultConfig("testnet", this.ckbRpc);
    // One persistent store per extension install: the node keeps its channels across restarts.
    await this.fiber.start(config, hexToBytes(this.keys.fiberKey), hexToBytes(this.keys.ckbKey), undefined, "info", "/perbyte-sharer");
    const info = await this.fiber.nodeInfo();
    this.pubkey = String(info.pubkey).replace(/^0x/, "").toLowerCase();
    this.log(`Fiber node started (${String(info.version)})`);
  }

  private script(): ccc.Script {
    if (!this.lock) throw new Error("node not started");
    return ccc.Script.from({ codeHash: this.lock.code_hash, hashType: this.lock.hash_type, args: this.lock.args });
  }

  /** This sharer's live rulebook cells (normally one), newest first. */
  async rulebookCells(): Promise<{ outPoint: string; data: string; capacity: bigint; cell: ccc.Cell }[]> {
    const out = [];
    for await (const cell of this.client.findCells({ script: this.script(), scriptType: "lock", scriptSearchMode: "exact", filter: { outputData: RULEBOOK_MAGIC_HEX, outputDataSearchMode: "prefix" }, withData: true }, "desc", 10)) {
      out.push({ outPoint: `${cell.outPoint.txHash}:${Number(cell.outPoint.index)}`, data: cell.outputData, capacity: cell.cellOutput.capacity, cell });
      if (out.length >= 4) break;
    }
    return out;
  }

  /**
   * Writes `data` as this sharer's rulebook cell under its own key, replacing any earlier one.
   * Change goes to a plain cell when there is enough for one, else into the rulebook cell itself.
   */
  async publishRulebook(data: string): Promise<string> {
    const signer = new ccc.SignerCkbPrivateKey(this.client, "0x" + this.keys.ckbKey);
    const old = await this.rulebookCells();
    const build = () => {
      const tx = ccc.Transaction.from({ outputs: [{ lock: this.script() }], outputsData: [data] });
      for (const c of old) tx.addInput({ previousOutput: c.cell.outPoint });
      return tx;
    };
    let tx = build();
    try {
      await tx.completeInputsByCapacity(signer);
      await tx.completeFeeBy(signer, 1000);
    } catch {
      tx = build();
      await tx.completeInputsByCapacity(signer);
      await tx.completeFeeChangeToOutput(signer, 0, 1000);
    }
    return signer.sendTransaction(tx);
  }

  async onchainShannons(): Promise<bigint | null> {
    if (!this.lock) return null;
    try {
      return await this.client.getBalance([{ codeHash: this.lock.code_hash, hashType: this.lock.hash_type, args: this.lock.args }]);
    } catch {
      return null;
    }
  }

  async connectHub(addr: string, hubPubkey: string | null): Promise<boolean> {
    if (hubPubkey && (await this.isPeer(hubPubkey))) return true;
    try {
      await this.fiber.connectPeer({ address: addr } as never);
    } catch (err) {
      this.log(`hub connect failed: ${(err as Error).message ?? err}`);
      return false;
    }
    return true;
  }

  async isPeer(pubkey: string): Promise<boolean> {
    const res = (await this.fiber.listPeers()) as unknown as { peers: { pubkey: string }[] };
    const want = pubkey.replace(/^0x/, "").toLowerCase();
    return res.peers.some((p) => String(p.pubkey).replace(/^0x/, "").toLowerCase() === want);
  }

  async channels(): Promise<ChannelView[]> {
    const res = (await this.fiber.listChannels({} as never)) as unknown as { channels: ChannelView[] };
    return res.channels;
  }

  // Same shapes as the fnn RPC (fiber-js takes the RPC params object).
  newInvoice(p: { amount: string; currency: string; description: string; expiry: string; hash_algorithm: "sha256" }) {
    // The node sits behind a private hub channel, so payers must pass a hop hint, and fnn only
    // accepts hop hints for invoices that allow trampoline routing.
    return this.fiber.newInvoice({ ...p, allow_trampoline_routing: true } as never) as unknown as Promise<{ invoice_address: string; invoice: { data: { payment_hash: string } } }>;
  }
  getInvoice(paymentHash: string) {
    return this.fiber.getInvoice({ payment_hash: paymentHash } as never) as unknown as Promise<{ status: "Open" | "Cancelled" | "Expired" | "Received" | "Paid" }>;
  }
  cancelInvoice(paymentHash: string) {
    return this.fiber.cancelInvoice({ payment_hash: paymentHash } as never);
  }

  /** Closes the hub channel cooperatively, paying this node's balance straight to `address`. */
  async cashOut(address: string): Promise<string[]> {
    const to = await ccc.Address.fromString(address, this.client);
    const closed: string[] = [];
    for (const c of await this.channels()) {
      if (c.state.state_name !== "ChannelReady") continue;
      await this.fiber.shutdownChannel({
        channel_id: c.channel_id,
        close_script: { code_hash: to.script.codeHash, hash_type: to.script.hashType, args: to.script.args },
        fee_rate: toHex(1000),
      } as never);
      closed.push(c.channel_id);
    }
    return closed;
  }
}
