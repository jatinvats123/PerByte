// Deploys PerByte to one Ubuntu/Debian server you control (x86_64 or ARM64), over SSH.
// Installs Docker and opens the host firewall for PerByte's ports if needed.
// Nothing goes through GitHub: the source is streamed to the server with tar over ssh, and the
// images are built there.
//
//   npm run deploy -- --host root@203.0.113.7 [--domain perbyte.example.com]
//                     [--identity ~/.ssh/id_ed25519] [--move-local] [--dir perbyte]
//
//   --domain      Public hostname (DNS A record -> server). Default: <ip-with-dashes>.sslip.io.
//   --move-local  Move this machine's gateway + hub Fiber nodes (keys, channels) and the gateway
//                 database to the server, so the deployed network starts with the funded channels
//                 you already have. Stop the local gateway app and the gateway/hub nodes first.
//                 Afterwards the local copies are renamed so they can never run twice.
//
// Re-running updates the code and restarts what changed; deploy/.env on the server is kept.
// The admin token is saved locally to data/deploy.json (gitignored), never printed.
import { spawn } from "node:child_process";
import crypto from "node:crypto";
import dns from "node:dns/promises";
import fs from "node:fs";
import net from "node:net";
import path from "node:path";
import { fileURLToPath } from "node:url";
import { parseArgs } from "node:util";
import { FiberClient, peerIdFromPubkey } from "@perbyte/fiber";
import { NODES } from "./topology.ts";

const root = path.resolve(path.dirname(fileURLToPath(import.meta.url)), "..");
const { values: a } = parseArgs({
  options: {
    host: { type: "string" },
    email: { type: "string" },
    domain: { type: "string" },
    identity: { type: "string" },
    dir: { type: "string", default: "perbyte" },
    "move-local": { type: "boolean", default: false },
  },
});
if (!a.host) {
  console.error("usage: npm run deploy -- --host user@server [--domain name] [--identity key] [--move-local]");
  process.exit(2);
}
const host = a.host;
const dir = a.dir!;
if (!/^[\w.~/-]+$/.test(dir)) throw new Error("--dir: letters, digits and . _ ~ / - only");
// Optional Let's Encrypt account contact (it no longer sends expiry e-mails). Read from the environment
// so it never has to appear on a command line.
const acmeEmail = a.email ?? process.env.PERBYTE_ACME_EMAIL ?? "";
if (acmeEmail && !/^[^@\s]+@[^@\s]+\.[^@\s]+$/.test(acmeEmail)) throw new Error("ACME e-mail does not look like an e-mail address");

const sshArgs = ["-o", "BatchMode=yes", "-o", "ConnectTimeout=15", ...(a.identity ? ["-i", a.identity] : []), host];
const step = (s: string) => console.log(`\n── ${s}`);

/** Runs a command on the server. Output streams through unless `capture`. */
function remote(cmd: string, opts: { capture?: boolean; input?: NodeJS.ReadableStream | string } = {}): Promise<string> {
  return new Promise((resolve, reject) => {
    const p = spawn("ssh", [...sshArgs, cmd], { stdio: [opts.input ? "pipe" : "ignore", opts.capture ? "pipe" : "inherit", "inherit"] });
    let out = "";
    p.stdout?.on("data", (d: Buffer) => (out += d));
    if (typeof opts.input === "string") p.stdin!.end(opts.input);
    else if (opts.input) opts.input.pipe(p.stdin!);
    p.on("error", reject);
    p.on("close", (code) => (code === 0 ? resolve(out.trim()) : reject(new Error(`ssh: \`${cmd.slice(0, 80)}\` exited ${code}`))));
  });
}

/** tar of `paths` (relative to root) streamed to `remoteCmd` on the server. */
function shipTar(paths: string[], remoteCmd: string, cwd = root, excludes: string[] = []): Promise<string> {
  const tar = spawn("tar", ["-czf", "-", ...excludes.flatMap((e) => ["--exclude", e]), ...paths], { cwd, stdio: ["ignore", "pipe", "inherit"] });
  return remote(remoteCmd, { input: tar.stdout });
}

const portOpen = (port: number) =>
  new Promise<boolean>((resolve) => {
    const s = net.connect(port, "127.0.0.1");
    s.once("connect", () => { s.destroy(); resolve(true); });
    s.once("error", () => resolve(false));
  });

// ── 1. Server checks ─────────────────────────────────────────────────────────
step(`Checking ${host}`);
const facts = await remote("uname -m; id -u; test -f " + `${dir}/deploy/.env` + " && echo has-env || echo no-env", { capture: true });
const [arch, uid, envState] = facts.split("\n").map((s) => s.trim());
if (arch !== "x86_64" && arch !== "aarch64") throw new Error(`server is ${arch}; Fiber publishes builds for x86_64 and aarch64 only`);
// Non-root users (e.g. `ubuntu` on Oracle Cloud) run Docker and system changes through sudo.
const sudo = uid === "0" ? "" : "sudo ";
const dk = `${sudo}docker`;

let compose = await remote(`${dk} compose version --short 2>/dev/null || echo none`, { capture: true });
if (compose === "none") {
  step("Installing Docker (Ubuntu/Debian packages)");
  await remote(
    `${sudo}apt-get update -qq && (${sudo}env DEBIAN_FRONTEND=noninteractive apt-get install -y -qq docker.io docker-compose-v2 || ${sudo}env DEBIAN_FRONTEND=noninteractive apt-get install -y -qq docker.io docker-compose-plugin) && ${sudo}systemctl enable --now docker`,
  );
  compose = await remote(`${dk} compose version --short`, { capture: true });
}
console.log(`${arch}, Docker Compose ${compose}`);

// Small servers (2 GB) can run out of memory during the first image build: add a 2 GB swap file once.
await remote(
  `if [ "$(awk '/MemTotal/{print $2}' /proc/meminfo)" -lt 3500000 ] && ! ${sudo}swapon --show | grep -q /swapfile; then ${sudo}fallocate -l 2G /swapfile && ${sudo}chmod 600 /swapfile && ${sudo}mkswap /swapfile >/dev/null && ${sudo}swapon /swapfile && (grep -q '^/swapfile' /etc/fstab || echo '/swapfile none swap sw 0 0' | ${sudo}tee -a /etc/fstab >/dev/null) && echo 'added 2 GB swap'; fi`,
);

// Some images (Oracle Cloud's Ubuntu) ship iptables rules that reject everything but SSH.
// Allow PerByte's public ports and keep the rules across reboots when netfilter-persistent exists.
await remote(
  `for p in 80/tcp 443/tcp 443/udp 8238/tcp 8890/tcp; do ${sudo}iptables -C INPUT -p \${p#*/} --dport \${p%/*} -j ACCEPT 2>/dev/null || ${sudo}iptables -I INPUT 1 -p \${p#*/} --dport \${p%/*} -j ACCEPT; done; command -v netfilter-persistent >/dev/null && ${sudo}netfilter-persistent save >/dev/null 2>&1; true`,
);

const sshHost = host.includes("@") ? host.split("@")[1]! : host;
const ip = net.isIP(sshHost) ? sshHost : (await dns.lookup(sshHost, { family: 4 })).address;
const domain = a.domain ?? `${ip.replace(/\./g, "-")}.sslip.io`;
console.log(`public address ${ip}, site https://${domain}`);

// ── 2. Optional: move local gateway + hub ───────────────────────────────────
const fiberPassword = process.env.FIBER_SECRET_KEY_PASSWORD ?? (a["move-local"] ? "perbyte-testnet-only" : crypto.randomBytes(24).toString("base64url"));
let hubPubkey: string | null = null;
if (a["move-local"]) {
  step("Moving the local gateway and hub to the server");
  for (const n of ["gateway", "hub"] as const) {
    if (!fs.existsSync(path.join(root, ".nodes", n, "ckb", "key"))) throw new Error(`.nodes/${n} not found (already moved?)`);
  }
  // The hub's identity (for its public address): saved by `npm run nodes:identity`, or read live.
  const savedPubkey = path.join(root, ".nodes", "hub", "pubkey");
  hubPubkey = fs.existsSync(savedPubkey)
    ? fs.readFileSync(savedPubkey, "utf8").trim()
    : ((await new FiberClient({ url: `http://127.0.0.1:${NODES.hub.rpc}`, name: "hub" }).nodeInfo().catch(() => null))?.pubkey ?? null);
  if (!hubPubkey) throw new Error("Unknown hub identity: start the local hub node, run `npm run nodes:identity`, stop it, and re-run.");
  const running = [];
  if (await portOpen(NODES.gateway.rpc)) running.push(`gateway Fiber node (RPC ${NODES.gateway.rpc})`);
  if (await portOpen(NODES.hub.rpc)) running.push(`hub Fiber node (RPC ${NODES.hub.rpc})`);
  if (await portOpen(8080)) running.push("gateway app (port 8080)");
  if (running.length) {
    throw new Error(`Stop these first (a node must never run in two places, or its channels can be lost):\n  - ${running.join("\n  - ")}`);
  }
  const vols = await remote(`${dk} volume ls -q`, { capture: true });
  for (const v of ["perbyte_hub-node", "perbyte_gateway-node", "perbyte_gateway-data"]) {
    if (vols.split("\n").includes(v)) throw new Error(`server already has volume ${v}; refusing to overwrite node data`);
  }
  const into = (vol: string, sub = "") =>
    `${dk} volume create --label com.docker.compose.project=perbyte --label com.docker.compose.volume=${vol.replace(/^perbyte_/, "")} ${vol} >/dev/null && ${dk} run --rm -i -v ${vol}:/data debian:bookworm-slim sh -c 'tar -xzf - -C /data${sub} && chown -R 1000:1000 /data'`;
  await shipTar(["."], into("perbyte_hub-node"), path.join(root, ".nodes", "hub"), ["./config.yml"]);
  await shipTar(["."], into("perbyte_gateway-node"), path.join(root, ".nodes", "gateway"), ["./config.yml"]);
  // The database and its write-ahead log: a process stopped without a clean close keeps recent rows in -wal.
  const dbFiles = ["gateway.db", "gateway.db-wal", "gateway.db-shm"].filter((f) => fs.existsSync(path.join(root, "data", f)));
  if (dbFiles.length) await shipTar(dbFiles, into("perbyte_gateway-data"), path.join(root, "data"));
  const stamp = new Date().toISOString().slice(0, 10);
  for (const n of ["gateway", "hub"]) {
    fs.renameSync(path.join(root, ".nodes", n), path.join(root, ".nodes", `moved-to-server-${n}-${stamp}`));
  }
  console.log("moved. Local copies renamed to .nodes/moved-to-server-*. Start only the sharer and wallet nodes locally from now on.");
}

// ── 3. Source ────────────────────────────────────────────────────────────────
step("Uploading source");
await shipTar(
  ["package.json", "package-lock.json", "tsconfig.base.json", "tsconfig.json", ".dockerignore", "packages", "apps", "scripts", "deploy"],
  `mkdir -p ${dir} && tar -xzf - -C ${dir}`,
  root,
  ["node_modules", "dist", "*.db", "*.db-*", ".env"],
);

// ── 4. Settings (first deploy only) ─────────────────────────────────────────
const localState = path.join(root, "data", "deploy.json");
if (envState === "no-env") {
  step("Writing deploy/.env on the server");
  const adminToken = crypto.randomBytes(32).toString("hex");
  const hubAddr = hubPubkey ? `/ip4/${ip}/tcp/8238/p2p/${await peerIdFromPubkey(hubPubkey)}` : "";
  const env = [
    `PERBYTE_DOMAIN=${domain}`,
    `ACME_EMAIL=${acmeEmail}`,
    `PERBYTE_ADMIN_TOKEN=${adminToken}`,
    `FIBER_SECRET_KEY_PASSWORD=${fiberPassword}`,
    `PERBYTE_PUBLIC_HUB_ADDR=${hubAddr}`,
    "",
  ].join("\n");
  await remote(`umask 077 && cat > ${dir}/deploy/.env`, { input: env });
  fs.mkdirSync(path.dirname(localState), { recursive: true });
  fs.writeFileSync(localState, JSON.stringify({ host, domain, adminToken, fiberPassword }, null, 2), { mode: 0o600 });
  console.log(`saved the admin token to ${path.relative(root, localState)}`);
} else {
  console.log("keeping the server's existing deploy/.env");
}

// ── 5. Build and start ──────────────────────────────────────────────────────
step("Building and starting (first build takes several minutes)");
await remote(`cd ${dir} && ${dk} compose -f deploy/compose.yml up -d --build --remove-orphans`);

// ── 6. Hub address for fresh nodes ──────────────────────────────────────────
const currentHub = await remote(`grep '^PERBYTE_PUBLIC_HUB_ADDR=' ${dir}/deploy/.env | cut -d= -f2-`, { capture: true });
if (!currentHub) {
  step("Reading the new hub's identity");
  let pubkey = "";
  for (let i = 0; i < 60 && !pubkey; i++) {
    const out = await remote(
      `cd ${dir} && ${dk} compose -f deploy/compose.yml exec -T node curl -s -X POST http://127.0.0.1:8237 -H 'content-type: application/json' -d '{"jsonrpc":"2.0","id":1,"method":"node_info","params":[]}' || true`,
      { capture: true },
    );
    pubkey = /"pubkey"\s*:\s*"(0x)?([0-9a-fA-F]{66})"/.exec(out)?.[2] ?? "";
    if (!pubkey) await new Promise((r) => setTimeout(r, 5000));
  }
  if (!pubkey) throw new Error("hub node did not answer; check: docker compose -f deploy/compose.yml logs node");
  const hubAddr = `/ip4/${ip}/tcp/8238/p2p/${await peerIdFromPubkey(pubkey)}`;
  await remote(`sed -i 's#^PERBYTE_PUBLIC_HUB_ADDR=.*#PERBYTE_PUBLIC_HUB_ADDR=${hubAddr}#' ${dir}/deploy/.env && cd ${dir} && ${dk} compose -f deploy/compose.yml up -d gateway`);
  console.log("fresh nodes have no CKB yet: fund them from https://faucet.nervos.org/ and open channels before sharers can be paid.");
}

// ── 7. Wait until the site answers ──────────────────────────────────────────
step(`Waiting for https://${domain}/health`);
let health: { ok?: boolean; fiber?: { version?: string } } | null = null;
for (let i = 0; i < 60 && !health?.ok; i++) {
  // During a restart Caddy answers 502 with an empty body: treat anything unparsable as "not yet".
  health = await fetch(`https://${domain}/health`).then((r) => r.json() as Promise<typeof health>).catch(() => null);
  if (!health?.ok) await new Promise((r) => setTimeout(r, 5000));
}
if (!health?.ok) {
  console.error(`not healthy yet. Check DNS for ${domain}, that ports 80, 443, 8238 and 8890 are open, and: docker compose -f deploy/compose.yml logs`);
  process.exit(1);
}

const hubAddr = await remote(`grep '^PERBYTE_PUBLIC_HUB_ADDR=' ${dir}/deploy/.env | cut -d= -f2-`, { capture: true });
console.log(`
PerByte is live on Fiber testnet (fnn ${health.fiber?.version ?? "?"}).

  Website        https://${domain}
  Operator       https://${domain}/admin   (token in ${path.relative(root, localState)})
  Buyer proxy    https://${domain}:8890
  Hub (P2P)      ${hubAddr}

Run this computer as a sharer against it:
  npm run nodes:start:wsl:local   (sharer + wallet only: the gateway and hub now run on the server)
  PERBYTE_GATEWAY_URL=https://${domain} PERBYTE_HUB_ADDR=${hubAddr} npm run sharer
`);
