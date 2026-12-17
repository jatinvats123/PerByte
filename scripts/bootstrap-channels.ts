// Connects peers and opens every channel in topology.ts that is not already open.
// Idempotent: re-running skips channels that exist (ready or still opening).
//
// Usage: npm run nodes:bootstrap
import {
  FiberClient,
  ckbToShannons,
  formatCkb,
  hexToBigInt,
  isChannelClosed,
  isChannelReady,
  nodeMultiaddr,
  toHex,
  waitForChannelReady,
  type Channel,
} from "@perbyte/fiber";
import { CHANNELS, NODES, rpcUrl, type NodeName } from "./topology.ts";

const clients = Object.fromEntries(
  (Object.keys(NODES) as NodeName[]).map((n) => [n, new FiberClient({ url: rpcUrl(n), name: n })]),
) as Record<NodeName, FiberClient>;

const pubkeys = {} as Record<NodeName, string>;
for (const name of Object.keys(NODES) as NodeName[]) {
  const info = await clients[name].nodeInfo();
  pubkeys[name] = info.pubkey;
  console.log(`${name.padEnd(8)} ${info.pubkey}  fnn ${info.version}`);
}

async function ensurePeer(from: NodeName, to: NodeName) {
  const peers = await clients[from].listPeers();
  if (peers.some((p) => p.pubkey === pubkeys[to])) return;
  await clients[from].connectPeer({ address: await nodeMultiaddr("127.0.0.1", NODES[to].p2p, pubkeys[to]) });
  for (let i = 0; i < 40; i++) {
    if ((await clients[from].listPeers()).some((p) => p.pubkey === pubkeys[to])) return;
    await new Promise((r) => setTimeout(r, 250));
  }
  throw new Error(`${from} could not connect to ${to}`);
}

for (const spec of CHANNELS) {
  const label = `${spec.from} → ${spec.to} (${spec.fundingCkb} CKB, ${spec.why})`;
  const client = clients[spec.from];
  // Only channels this node funded count: the peer may also have funded one toward us.
  const funded = (c: Channel) => !c.is_acceptor;
  const all = await client.listChannels({ pubkey: pubkeys[spec.to], include_closed: true });
  const existing = all.filter((c) => funded(c) && !isChannelClosed(c));
  if (existing.length > 0) {
    const c = existing[0]!;
    console.log(`skip   ${label}: already ${c.state.state_name}, local ${formatCkb(hexToBigInt(c.local_balance))} CKB`);
    if (!isChannelReady(c)) await waitForChannelReady(client, pubkeys[spec.to], { filter: (x) => x.channel_id === c.channel_id });
    continue;
  }
  const knownIds = new Set(all.map((c) => c.channel_id));
  await ensurePeer(spec.from, spec.to);
  const started = Date.now();
  const { temporary_channel_id } = await client.openChannel({
    pubkey: pubkeys[spec.to],
    funding_amount: toHex(ckbToShannons(spec.fundingCkb)),
    public: true,
  });
  console.log(`open   ${label}: temp id ${temporary_channel_id.slice(0, 12)}…`);
  const ready = await waitForChannelReady(client, pubkeys[spec.to], { filter: (c) => funded(c) && !knownIds.has(c.channel_id) });
  console.log(`ready  ${label} in ${((Date.now() - started) / 1000).toFixed(0)} s, local ${formatCkb(hexToBigInt(ready.local_balance))} CKB, id ${ready.channel_id}`);
}

console.log("\nAll channels ready.");
