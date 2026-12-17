// Saves each running local node's identity pubkey to .nodes/<name>/pubkey and prints its peer
// address. Deploy uses the hub's to build the public hub address while the hub is stopped.
import fs from "node:fs";
import path from "node:path";
import { fileURLToPath } from "node:url";
import { FiberClient, peerIdFromPubkey } from "@perbyte/fiber";
import { NODES, type NodeName } from "./topology.ts";

const root = path.resolve(path.dirname(fileURLToPath(import.meta.url)), "..");
for (const [name, n] of Object.entries(NODES) as [NodeName, (typeof NODES)[NodeName]][]) {
  const info = await new FiberClient({ url: `http://127.0.0.1:${n.rpc}`, name, timeoutMs: 3000 }).nodeInfo().catch(() => null);
  if (!info) {
    console.log(`${name.padEnd(8)} not running`);
    continue;
  }
  const pubkey = info.pubkey.replace(/^0x/, "");
  fs.writeFileSync(path.join(root, ".nodes", name, "pubkey"), pubkey + "\n");
  console.log(`${name.padEnd(8)} /ip4/127.0.0.1/tcp/${n.p2p}/p2p/${await peerIdFromPubkey(pubkey)}`);
}
