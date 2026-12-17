// Development helper: pays a Fiber invoice from one of the local testnet nodes (default: wallet),
// e.g. a buyer top-up invoice shown in the web console.
//
//   npm run dev:pay -- <invoice> [--from wallet] [--hub /ip4/<server>/tcp/8238/p2p/<id>]
//
// --hub (or PERBYTE_HUB_ADDR) connects the paying node to a deployed hub first.
import { parseArgs } from "node:util";
import { FiberClient, formatCkb, hexToBigInt, waitForPayment } from "@perbyte/fiber";
import { normalizePeerAddr } from "@perbyte/protocol";
import { NODES, rpcUrl, type NodeName } from "./topology.ts";

const { values, positionals } = parseArgs({ allowPositionals: true, options: { from: { type: "string", default: "wallet" }, hub: { type: "string" } } });
const invoice = positionals[0];
if (!invoice) {
  console.error("usage: npm run dev:pay -- <invoice> [--from wallet|gateway|hub|sharer]");
  process.exit(2);
}
if (!(values.from! in NODES)) throw new Error(`unknown node ${values.from}`);
const node = new FiberClient({ url: rpcUrl(values.from as NodeName), name: values.from! });

const hub = values.hub ?? process.env.PERBYTE_HUB_ADDR;
if (hub) {
  await node.connectPeer({ address: normalizePeerAddr(hub), save: true });
  await new Promise((r) => setTimeout(r, 2000)); // let channel state sync before routing
}
const parsed = await node.parseInvoice(invoice);
const amount = parsed.amount ? hexToBigInt(parsed.amount) : 0n;
console.log(`paying ${formatCkb(amount)} CKB from ${values.from} (payment hash ${parsed.data.payment_hash.slice(0, 18)}…)`);
const t0 = Date.now();
const sent = await node.sendPayment({ invoice });
const done = await waitForPayment(node, sent.payment_hash, { timeoutMs: 60_000 });
if (done.status !== "Success") {
  console.error(`payment failed: ${done.failed_error ?? done.status}`);
  process.exit(1);
}
console.log(`paid in ${Date.now() - t0} ms, routing fee ${formatCkb(hexToBigInt(done.fee))} CKB`);
