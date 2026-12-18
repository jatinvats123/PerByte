// Sends testnet CKB from an operator wallet to a new sharer node, so it can accept its first
// channel without the sharer ever touching a faucet. Testnet only: loadSponsor refuses mainnet.
//
// The wallet must be its own key, not a Fiber node's: fnn spends its node's cells to fund channels,
// and two spenders of the same cells would race each other.
import fs from "node:fs";
import { ccc } from "@ckb-ccc/core";
import type { LockScript } from "@perbyte/protocol";
import type { Sponsor } from "./liquidity.ts";
import { chainAnchorWriter, makeClient, type AnchorWriter } from "./chain.ts";

/** The operator's testnet wallet: sponsors sharers' deposits and anchors receipt roots. */
export function loadOperatorWallet(keyFile: string, ckbRpc: string | null): { sponsor: Sponsor; anchors: AnchorWriter } {
  const key = fs.readFileSync(keyFile, "utf8").trim().replace(/^0x/, "");
  if (!/^[0-9a-f]{64}$/i.test(key)) throw new Error(`${keyFile}: expected a 64-hex-char CKB private key`);
  const client = makeClient(ckbRpc);
  const signer = new ccc.SignerCkbPrivateKey(client, "0x" + key);
  // Every transaction from this wallet runs one at a time so two never pick the same input cells.
  let last: Promise<unknown> = Promise.resolve();
  const queue = <T>(job: () => Promise<T>): Promise<T> => {
    const next = last.catch(() => {}).then(job);
    last = next;
    return next;
  };
  return { sponsor: makeSponsor(client, signer, queue), anchors: chainAnchorWriter(client, signer, queue) };
}

export function loadSponsor(keyFile: string, ckbRpc: string | null): Sponsor {
  return loadOperatorWallet(keyFile, ckbRpc).sponsor;
}

function makeSponsor(client: ccc.Client, signer: ccc.SignerCkbPrivateKey, queue: <T>(job: () => Promise<T>) => Promise<T>): Sponsor {
  return {
    send(lock: LockScript, shannons: bigint) {
      return queue(async () => {
        const tx = ccc.Transaction.from({
          outputs: [{ lock: { codeHash: lock.code_hash, hashType: lock.hash_type, args: lock.args }, capacity: shannons }],
          outputsData: ["0x"],
        });
        await tx.completeInputsByCapacity(signer);
        await tx.completeFeeBy(signer, 1000);
        return signer.sendTransaction(tx);
      });
    },
    async waitCommitted(txHash: string, timeoutMs: number) {
      const res = await client.waitTransaction(txHash, 0, timeoutMs, 2_000);
      if (!res || res.status !== "committed") throw new Error(`deposit ${txHash.slice(0, 12)} not committed (status ${res?.status ?? "unknown"})`);
    },
  };
}
