// CKB access for the public ledger: reading sharers' rulebook cells, and writing the operator's
// receipt-root anchor cell. All chain I/O goes through here so tests can swap it for a fake.
import { ccc } from "@ckb-ccc/core";
import { ANCHOR_MAGIC_HEX, RULEBOOK_MAGIC_HEX, bytesToHex, type LockScript } from "@perbyte/protocol";

export interface CellRef { outPoint: string; data: string }

export interface RulebookFinder {
  /** The newest rulebook cell under `lock`, or null if there is none. */
  find(lock: LockScript): Promise<CellRef | null>;
}

export interface AnchorWriter {
  /** Replaces the operator's anchor cell with one holding `data`; resolves with the tx hash. */
  writeAnchor(data: Uint8Array): Promise<string>;
  waitCommitted(txHash: string, timeoutMs: number): Promise<void>;
}

export const toCccScript = (l: LockScript) => ccc.Script.from({ codeHash: l.code_hash, hashType: l.hash_type, args: l.args });
const ref = (o: { txHash: string; index: bigint | number }) => `${o.txHash}:${Number(o.index)}`;

export function makeClient(ckbRpc: string | null): ccc.Client {
  return ckbRpc ? new ccc.ClientPublicTestnet({ url: ckbRpc }) : new ccc.ClientPublicTestnet();
}

/** Live cells under a lock whose data starts with `prefix`, newest first. */
async function cellsWithPrefix(client: ccc.Client, lock: ccc.ScriptLike, prefix: string, limit = 4): Promise<ccc.Cell[]> {
  const out: ccc.Cell[] = [];
  for await (const cell of client.findCells({ script: lock, scriptType: "lock", scriptSearchMode: "exact", filter: { outputData: prefix, outputDataSearchMode: "prefix" }, withData: true }, "desc", 10)) {
    out.push(cell);
    if (out.length >= limit) break;
  }
  return out;
}

export function chainRulebookFinder(client: ccc.Client): RulebookFinder {
  return {
    async find(lock) {
      const [cell] = await cellsWithPrefix(client, toCccScript(lock), RULEBOOK_MAGIC_HEX, 1);
      return cell ? { outPoint: ref(cell.outPoint), data: cell.outputData } : null;
    },
  };
}

/**
 * Anchor writer on the operator wallet. `queue` serializes it with the wallet's other sends (the
 * sponsorship deposits) so two transactions never spend the same cell.
 */
export function chainAnchorWriter(client: ccc.Client, signer: ccc.SignerCkbPrivateKey, queue: <T>(job: () => Promise<T>) => Promise<T>): AnchorWriter {
  return {
    writeAnchor(data) {
      return queue(async () => {
        const lock = (await signer.getRecommendedAddressObj()).script;
        const previous = await cellsWithPrefix(client, lock, ANCHOR_MAGIC_HEX, 8);
        const tx = ccc.Transaction.from({ outputs: [{ lock }], outputsData: [bytesToHex(data)] });
        // Spend the previous anchor cell(s): one live anchor at a time; the history is the chain of txs.
        for (const c of previous) tx.addInput({ previousOutput: c.outPoint });
        await tx.completeInputsByCapacity(signer);
        await tx.completeFeeBy(signer, 1000);
        return signer.sendTransaction(tx);
      });
    },
    async waitCommitted(txHash, timeoutMs) {
      const res = await client.waitTransaction(txHash, 0, timeoutMs, 2_000);
      if (!res || res.status !== "committed") throw new Error(`anchor ${txHash.slice(0, 12)} not committed (status ${res?.status ?? "unknown"})`);
    },
  };
}
