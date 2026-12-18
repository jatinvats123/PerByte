# PerByte Share

**Get paid for every megabyte of home bandwidth you share, settled instantly over [Fiber Network](https://github.com/nervosnetwork/fiber).**

PerByte is a residential bandwidth network where the payment *is* the meter. Verified buyers send traffic through a gateway; consenting sharers relay it from their home connection; and the gateway pays each sharer **one Fiber payment per MiB**, before more bytes are allowed to flow. A sharer is never more than about one MiB ahead of what they've been paid.

Everything runs on CKB / Fiber **testnet**.

```
buyer ──HTTPS proxy / API──► gateway ──/tunnel (WebSocket)──► sharer (desktop agent or Chrome extension)
                               │                                   │ relays from its own home connection
                               │◄─────── metered DATA frames ──────┘ (1 invoice per MiB from the sharer's node)
                               │
          gateway's Fiber node ──► hub (LSP) ──► sharer's Fiber node     pays each MiB before more bytes flow
```

## What's in it

- **Pay-per-MiB metering.** The sharer's own node issues an invoice per MiB. A tick counts only once that node reports it Paid. Bytes never run past paid ticks plus a small credit (`PayGuard`).
- **Two ways to share.**
  - **Desktop agent** (`apps/sharer-agent`): runs next to your own `fnn` node, handles proxy `CONNECT` tunnels and page fetches.
  - **Browser extension** (`apps/sharer-extension`): a Fiber node runs *inside* Chrome (fiber-js, WASM). No node to install and no faucet: the gateway sponsors the deposit and the hub opens a private channel to you.
- **Buyers.** Apply on the website, get reviewed, top up with a Fiber invoice, then use the HTTPS proxy (port 8890) within an approved allowlist. Billing is per byte.
- **LocalView** (`/localview`): see a page the way a real home connection in another country gets it. The page is fetched through a sharer whose exit country has been verified, then shown in a sandboxed iframe with timing, size, cost and the Fiber payments that settled while it loaded.
- **Reliability and failover.** Sharers are ranked by a 7-day reliability score. If a sharer drops mid-download, the download resumes on another one with HTTP `Range`.
- **Trust layer on CKB.**
  - *Rulebook cells*: each sharer writes their limits (daily cap, hours, refused uses) in a cell under their own key, and the gateway must obey it.
  - *Receipt roots*: the Merkle root of each day's payments (with preimages as proof of payment) is anchored on chain.
  - Anyone can check both with `npm run verify`.
- **Live pilot.** Four hypotheses (fast payments, no one stiffed, no-operator onboarding, retention) are judged live from the gateway's own records at `/network`.

## Repository layout

```
apps/
  gateway/            Hono API, buyer proxy, sharer tunnel server, paymaster, metering, liquidity, receipts (SQLite)
  sharer-agent/       Desktop sharer: tunnel client, relay, billing against a local fnn node, local control API
  sharer-extension/   Chrome MV3 extension with an in-browser Fiber node (esbuild); e2e scripts with puppeteer
  web/                React 19 + Vite 6 + Tailwind 4 website: landing, share, buyers, live ledger, network, LocalView, admin
packages/
  fiber/              Typed client for the fnn v0.10.x JSON-RPC API
  protocol/           Tunnel frames and messages, tick ledger, policy matching, pricing, rulebook and receipt encodings
scripts/              Node setup, channel bootstrap, dev helpers, deploy, verify, pilot report
deploy/               Dockerfile, docker compose, Caddyfile, entrypoints, .env.example
docs/                 Design notes, see below
```

## Requirements

- **Node.js 24** and npm (workspaces)
- **fnn v0.10.1**, the Fiber node, Linux portable build, unpacked into `runtime/fnn/` so that `runtime/fnn/fnn` and `runtime/fnn/config/testnet/config.yml` exist. Get it from the [Fiber releases](https://github.com/nervosnetwork/fiber/releases/tag/v0.10.1). `runtime/` is gitignored.
  - On Windows, the nodes run under WSL. If the WSL distro has no compatible glibc (for example the musl-based `docker-desktop` distro), put a glibc loader and libraries in `runtime/glibc/` and `start-nodes.sh` will use them.
- **Testnet CKB** for each local node (from the CKB testnet faucet), to fund channels.
- For deployment: one Ubuntu/Debian server (x86_64 or ARM64) reachable over SSH.

## Quick start (local testnet)

The local network has four Fiber nodes (see `scripts/topology.ts`):

| node | RPC | P2P | role |
|---|---|---|---|
| gateway | 8227 | 8228 | pays sharers per MiB, issues buyer top-up invoices |
| hub | 8237 | 8238 (ws 8239) | routes payments; the LSP that gives sharers inbound liquidity |
| sharer | 8247 | 8248 | receives per-MiB payments |
| wallet | 8257 | 8258 | demo buyer wallet that pays top-ups |

```powershell
npm install
```

1. Generate node configs and keys. This prints each node's CKB address and balance. Fund them from the testnet faucet.

   ```powershell
   npm run nodes:setup
   ```

2. Start the Fiber nodes (Linux, or WSL on Windows). Logs go to `logs/<node>.log`.

   ```powershell
   npm run nodes:start
   ```

   The `nodes:start:wsl*` scripts in `package.json` wrap this for WSL. They contain an absolute path, so adjust it for your machine.

3. Open the channels in the topology. This is idempotent.

   ```powershell
   npm run nodes:bootstrap
   ```

4. Run the gateway, a sharer and the website, each in its own terminal:

   ```powershell
   npm run gateway
   ```

   ```powershell
   npm run sharer
   ```

   ```powershell
   npm run web
   ```

   The gateway API listens on `http://127.0.0.1:8080` and the buyer proxy on `127.0.0.1:8890`. The website is on `http://localhost:5173`, and the sharer agent's local control API on `127.0.0.1:7777`.

5. Create a test buyer, top it up from the wallet node, and push some traffic so the sharer earns:

   ```powershell
   npm run dev:buyer -- --topup 200 --pattern example.com
   ```

   ```powershell
   npm run dev:traffic -- --mib 50 --parallel 3
   ```

   Buyer credentials go to `data/dev-buyer.json` (gitignored) and are never printed.

### Browser sharer

```powershell
npm run build -w @perbyte/sharer-extension
```

Then load `apps/sharer-extension/dist/` at `chrome://extensions` → **Load unpacked**. To point it at a deployed gateway, set `PERBYTE_GATEWAY_URL` before building. Headless checks: `npx tsx apps/sharer-extension/e2e/smoke.ts` (local gateway) and `e2e/live.ts` / `e2e/failover.ts` (deployed gateway).

## Configuration

All settings are environment variables, validated with zod at startup. Defaults match the local topology.

**Gateway** (`apps/gateway/src/config.ts`), most used:

| variable | default | meaning |
|---|---|---|
| `PERBYTE_API_HOST` / `PERBYTE_API_PORT` | `127.0.0.1` / `8080` | API and website backend |
| `PERBYTE_PROXY_HOST` / `PERBYTE_PROXY_PORT` | `127.0.0.1` / `8890` | buyer proxy |
| `PERBYTE_PROXY_TLS_CERT` / `_KEY` | none | serve the buyer proxy over TLS, so API keys never cross the network in clear text |
| `PERBYTE_FIBER_RPC` | `http://127.0.0.1:8227` | the gateway's own fnn node |
| `PERBYTE_DB` | `data/gateway.db` | SQLite database |
| `PERBYTE_SHARER_PRICE_PER_MIB` | `1000000` | shannons paid to a sharer per MiB (0.01 CKB) |
| `PERBYTE_BUYER_PRICE_PER_MIB` | `3000000` | shannons charged to a buyer per MiB; must exceed the sharer price |
| `PERBYTE_TICK_BYTES` | `1048576` | bytes per payment tick |
| `PERBYTE_PREPAY_TICKS` / `PERBYTE_CREDIT_TICKS` | `3` / `1` | ticks paid ahead of traffic / credit allowed before payment |
| `PERBYTE_ADMIN_TOKEN` | none | admin API token, required in production |
| `PERBYTE_HUB_RPC`, `PERBYTE_HUB_WSS_ADDR` | none | enable browser sharers: the hub opens a private channel to each one |
| `PERBYTE_CHANNEL_FUNDING_CKB` / `PERBYTE_HUB_FEE_PPM` | `500` / `1000` | hub channel size per browser sharer / the operator's forwarding fee |
| `PERBYTE_SPONSOR_KEY_FILE` | none | testnet wallet that sponsors new sharers' deposits and anchors receipt roots |
| `PERBYTE_RULEBOOKS` | on in production | read and enforce sharers' rulebook cells |
| `PERBYTE_ANCHOR_EVERY_MIN` | `60` | minutes between receipt-root anchors; `0` turns it off |
| `PERBYTE_GEOIP_URL` | `https://ipinfo.io/{ip}/json` | IP lookup used to verify a sharer's exit country; empty turns it off |
| `PERBYTE_SANDBOX_FETCHES_PER_DAY` / `_BYTES_PER_DAY` | `30` / 40 MiB | LocalView free sandbox limits per visitor |

**Sharer agent** (`apps/sharer-agent/src/config.ts`): `PERBYTE_GATEWAY_URL` (default `http://127.0.0.1:8080`), `PERBYTE_FIBER_RPC` (default `http://127.0.0.1:8247`), `PERBYTE_COUNTRY`, `PERBYTE_TIMEZONE`, `PERBYTE_HUB_ADDR`, `PERBYTE_AGENT_UI_PORT` (default `7777`, loopback only).

For production values, see [`deploy/.env.example`](deploy/.env.example).

## Deploying

`scripts/deploy.ts` deploys to one server over SSH. It installs Docker if needed, opens the firewall, streams the source with tar over ssh (nothing goes through GitHub), and builds the images there.

```powershell
npm run deploy -- --host root@203.0.113.7 --domain perbyte.example.com
```

- Without `--domain`, it uses `<ip-with-dashes>.sslip.io`.
- `--move-local` moves your local gateway and hub nodes (keys and funded channels) and the gateway database to the server. Stop them locally first. The local copies are then renamed so they can never run twice.
- Re-running updates the code and keeps `deploy/.env` on the server. The admin token is saved locally to `data/deploy.json` (gitignored), never printed.

The compose stack (`deploy/compose.yml`):

| service | what | ports |
|---|---|---|
| `web` | Caddy: HTTPS site, `/api`, `/tunnel`, and `wss://fiber.<domain>` for browser sharers | 80, 443 |
| `node` | the hub's fnn node | 8238 (Fiber P2P), 8890 (buyer proxy) |
| `fnn-gw` | the gateway's fnn node | internal |
| `gateway` | the PerByte gateway | internal |

The three node-side services share one network namespace, so neither Fiber RPC (which has no authentication) is reachable from outside. The `fnn` image downloads the official v0.10.1 release and verifies its checksum.

## Testing

```powershell
npm run typecheck
```

```powershell
npm test
```

`npm test` runs the Node test runner over `packages/*/test` and `apps/*/test`, with Fiber, the hub and IP lookup faked (`apps/gateway/test/fake-fiber.ts`). It covers the tunnel protocol, the tick ledger, per-MiB payment and cut-off, buyer billing and allowlists, LocalView, failover with `Range` resume, reliability scores, pilot hypotheses, rulebooks and receipts.

## Verifying the public ledger

```powershell
npm run verify -- --gateway https://<domain>
```

This trusts neither the gateway nor this repo. It checks that:

- every receipt's preimage hashes to its payment hash, and the totals add up;
- every anchored receipt root matches the root recomputed locally from the CKB transaction's cell;
- every stream routed under a rulebook cell kept to it (use allowed, inside hours, under the daily cap).

## Other scripts

| command | what |
|---|---|
| `npm run nodes:identity` | save each local node's pubkey and print its peer address |
| `npm run dev:pay -- <invoice>` | pay a Fiber invoice from a local node (default: `wallet`) |
| `npm run sharer:rules -- --cap-mib 2048 --hours 8-23 --block ad_verification` | publish a desktop sharer's rulebook cell (needs about 97 CKB) |
| `npm run pilot:report -- --gateway https://<domain> --out docs/pilot-report.md` | write the pilot report from the live API |

## Docs

- [Browser sharer and LocalView](docs/browser-sharer-and-localview.md): fetch jobs, zero-setup liquidity, sharer-side safety, live testnet results
- [The pilot](docs/pilot.md): reliability scoring, failover, hypotheses and their live results
- [Receipts and rulebooks on CKB](docs/receipts-and-rulebooks.md): cell layouts, Merkle receipts, public API, verification
- [docs/TECHNICAL.md](docs/TECHNICAL.md): architecture and the per-MiB money loop
- [NOT-VERIFIED.md](NOT-VERIFIED.md): what is real, limited or unproven
- [evidence/](evidence): on-chain transactions and live runs

## Known limits

- Testnet only. Browser node keys live in extension storage, and the browser node runs no watchtower, so sharers should cash out from time to time.
- The extension's LAN guard can't see intermediate redirect hops or stop DNS rebinding. Buyers are reviewed and limited to allowlists to make up for it.
- Exit-country verification depends on a third-party IP database.
- Payment latency between a far-away hub and its sharers can exceed 1 s (pilot hypothesis H1). See [docs/pilot.md](docs/pilot.md).
