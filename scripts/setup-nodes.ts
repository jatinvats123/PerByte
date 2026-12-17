// Generates fnn config.yml for every node in topology.ts from the official testnet
// template shipped with fnn, and prints each node's CKB address and on-chain balance.
// Keys live at .nodes/<name>/ckb/key (64 hex chars); missing keys are generated.
//
// Usage: npm run nodes:setup
import fs from "node:fs";
import path from "node:path";
import crypto from "node:crypto";
import { fileURLToPath } from "node:url";
import { ccc } from "@ckb-ccc/core";
import { NODES } from "./topology.ts";

const root = path.resolve(path.dirname(fileURLToPath(import.meta.url)), "..");
const template = fs.readFileSync(path.join(root, "runtime/fnn/config/testnet/config.yml"), "utf8");
const client = new ccc.ClientPublicTestnet();
const summary: Record<string, unknown> = {};

for (const [name, n] of Object.entries(NODES)) {
  const dir = path.join(root, ".nodes", name);
  fs.mkdirSync(path.join(dir, "ckb"), { recursive: true });
  const keyFile = path.join(dir, "ckb", "key");
  if (!fs.existsSync(keyFile)) fs.writeFileSync(keyFile, crypto.randomBytes(32).toString("hex") + "\n");
  const key = fs.readFileSync(keyFile, "utf8").trim();
  if (!/^[0-9a-f]{64}$/i.test(key)) throw new Error(`${keyFile}: expected 64 hex chars`);

  const p2p = `listening_addr: "/ip4/127.0.0.1/tcp/${n.p2p}"`;
  let cfg = template
    .replace(/listening_addr: "\/ip4\/[^"]+\/tcp\/8228"/, p2p)
    .replace(/announce_listening_addr: true/, "announce_listening_addr: false")
    .replace(/listening_addr: "127\.0\.0\.1:8227"/, `listening_addr: "127.0.0.1:${n.rpc}"`);
  if (n.ws) cfg = cfg.replace(p2p, `${p2p}\n  listening_addrs:\n    - "/ip4/0.0.0.0/tcp/${n.ws}/ws"`);
  if (!cfg.includes(`127.0.0.1:${n.rpc}`) || !cfg.includes(`tcp/${n.p2p}"`)) {
    throw new Error(`fnn config template changed; could not set ports for ${name}`);
  }
  fs.writeFileSync(path.join(dir, "config.yml"), cfg);

  const signer = new ccc.SignerCkbPrivateKey(client, "0x" + key);
  const address = await signer.getRecommendedAddress();
  const lock = (await signer.getRecommendedAddressObj()).script;
  const balanceCkb = Number(await client.getBalance([lock])) / 1e8;
  summary[name] = { address, rpc: n.rpc, p2p: n.p2p, balanceCkb };
  console.log(`${name.padEnd(8)} ${balanceCkb.toFixed(2).padStart(12)} CKB  ${address}`);
}

fs.writeFileSync(path.join(root, ".nodes", "nodes.json"), JSON.stringify(summary, null, 2));
console.log("\nUnfunded node? Claim testnet CKB at https://faucet.nervos.org/");
process.exit(0);
