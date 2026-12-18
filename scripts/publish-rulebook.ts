// Publishes a desktop sharer's rulebook as a CKB cell under its Fiber node's own key, so the
// gateway must obey it (the browser extension does this by itself).
//
//   npm run sharer:rules -- --cap-mib 2048 --hours 8-23 --block ad_verification,seo_monitoring
//                           [--tz Asia/Kolkata] [--key .nodes/sharer/ckb/key] [--rpc http://127.0.0.1:8247]
// Needs about 97 CKB on the node's address (its on-chain balance; testnet faucet).
import fs from "node:fs";
import { parseArgs } from "node:util";
import { ccc } from "@ckb-ccc/core";
import { FiberClient } from "@perbyte/fiber";
import { RULEBOOK_CATEGORIES, RULEBOOK_MAGIC_HEX, bytesToHex, decodeRulebook, encodeRulebook, rulebookFor } from "@perbyte/protocol";

const { values: a } = parseArgs({ options: {
  "cap-mib": { type: "string", default: "0" },
  hours: { type: "string", default: "" },
  block: { type: "string", default: "" },
  tz: { type: "string", default: Intl.DateTimeFormat().resolvedOptions().timeZone || "UTC" },
  key: { type: "string", default: ".nodes/sharer/ckb/key" },
  rpc: { type: "string", default: process.env.PERBYTE_FIBER_RPC ?? "http://127.0.0.1:8247" },
  ckb: { type: "string" },
} });

const hours: number[] = [];
for (const part of a.hours!.split(",").filter(Boolean)) {
  const [from, to] = part.split("-").map(Number);
  if (!Number.isInteger(from) || from! < 0 || from! > 23) throw new Error(`--hours: bad range ${part}`);
  for (let h = from!; h <= (to ?? from!); h++) hours.push(h % 24);
}
const blocked = a.block!.split(",").filter(Boolean);
for (const b of blocked) if (!RULEBOOK_CATEGORIES.includes(b as never)) throw new Error(`--block: unknown category ${b} (one of ${RULEBOOK_CATEGORIES.join(", ")})`);

const info = await new FiberClient({ url: a.rpc!, name: "sharer" }).nodeInfo();
const pubkey = String(info.pubkey).replace(/^0x/, "");
const rules = rulebookFor(pubkey, { dailyCapMiB: Number(a["cap-mib"]), allowedHours: hours, timezone: a.tz!, blockedCategories: blocked });
const data = bytesToHex(encodeRulebook(rules));

const client = a.ckb ? new ccc.ClientPublicTestnet({ url: a.ckb }) : new ccc.ClientPublicTestnet();
const signer = new ccc.SignerCkbPrivateKey(client, "0x" + fs.readFileSync(a.key!, "utf8").trim().replace(/^0x/, ""));
const lock = (await signer.getRecommendedAddressObj()).script;
const nodeLock = info.default_funding_lock_script;
if (nodeLock && nodeLock.args.toLowerCase() !== lock.args.toLowerCase()) throw new Error("--key is not this Fiber node's key (its funding lock differs)");

const old: ccc.Cell[] = [];
for await (const c of client.findCells({ script: lock, scriptType: "lock", scriptSearchMode: "exact", filter: { outputData: RULEBOOK_MAGIC_HEX, outputDataSearchMode: "prefix" }, withData: true }, "desc", 10)) old.push(c);
if (old[0]?.outputData.toLowerCase() === data.toLowerCase()) {
  console.log("rulebook already on chain:", `${old[0].outPoint.txHash}:${Number(old[0].outPoint.index)}`, decodeRulebook(data));
  process.exit(0);
}
const tx = ccc.Transaction.from({ outputs: [{ lock }], outputsData: [data] });
for (const c of old) tx.addInput({ previousOutput: c.outPoint });
await tx.completeInputsByCapacity(signer);
await tx.completeFeeBy(signer, 1000);
const hash = await signer.sendTransaction(tx);
console.log("rulebook sent:", hash, rules);
console.log("the gateway enforces it from the next minute; see https://testnet.explorer.nervos.org/transaction/" + hash);
process.exit(0);
