# Browser sharer and LocalView

Two features built on the existing gateway, tunnel and per-MiB payment loop:

- **Browser sharer** (`apps/sharer-extension`): a Chrome extension. Anyone can share bandwidth without installing a node or touching a faucet. A Fiber node runs inside the extension (fiber-js, WASM).
- **LocalView** (`/localview` on the website, `POST /api/localview/fetch`): enter a URL, pick one or two countries, and see the page as a real home connection there gets it. The gateway checks the exit's country and network, shows the timing, size and cost, and lists the Fiber payments that settled while the page loaded.

## How a fetch flows

```
LocalView page ──POST /api/localview/fetch──► gateway ──"fetch" job over /tunnel──► sharer (extension or desktop agent)
                                                ▲                                    │ fetches the https page from its own connection
                                                │◄── fetch_head + DATA frames ───────┘ (metered; 1 invoice per MiB from the sharer's node)
                                                │
            gateway node ──► hub ──(private channel)──► sharer's node      pays each MiB before more bytes flow
```

- Fetch jobs are new protocol messages: `fetch` → `fetch_head` (or `open_failed`), then DATA frames, then `close`. Each sharer announces `capabilities` in `hello`. The extension does `fetch` only. The desktop agent does `connect` and `fetch`. `pick()` routes by capability.
- Billing is unchanged. The bytes go through the same `SharerSession`/`PayGuard` as CONNECT tunnels: no byte beyond paid ticks plus credit, and a tick counts only when the sharer's own node reports the invoice Paid.
- A paid buyer (API key) is billed per byte by `BuyerMeter`, limited to its approved allowlist. Visitors with no key use the **sandbox**: a fixed list of public sites (`DEFAULT_SANDBOX_HOSTS`), capped per visitor per day (`PERBYTE_SANDBOX_*`), paid for by the operator.
- **Verified exit** (`exit.ts`): when a sharer connects, the gateway looks up its public IP (ipinfo-compatible, `PERBYTE_GEOIP_URL`). It then routes by the *exit* country, not the declared one. The API shows the country and network, and a masked IP.
- **Preview**: the page is served from `/api/localview/view/:id` with its own CSP (`sandbox`, `default-src 'none'`, https images and styles only). It sits in a `sandbox=""` iframe. Scripts never run. Images load from the viewer's browser.
- **Recorded fetches (`localview_showcase`)**: when no home sharer is online, `/localview` shows the latest recorded fetches per country (up to 3 kept per country in SQLite, HTML capped at 1 MiB, served via `/api/localview/recent` and `/api/localview/view/:id` with the same preview CSP), clearly labelled as recorded with how long ago they ran and Fiber payment receipts (`paymentHash` + `preimage`) verifiable in the browser. **Privacy rule:** only complete (`outcome = "ok"`) free-sandbox fetches to hosts in `DEFAULT_SANDBOX_HOSTS` are saved; buyer-key fetches, private URLs, unmasked exit IPs and buyer identities are never stored or published.

## How a browser sharer gets paid with no setup (`liquidity.ts`)

1. The extension starts its Fiber node, registers (`/api/sharers/register`), opens the tunnel with `client: "browser"` and its wallet lock, and dials the hub over wss.
2. The gateway's `LiquidityDesk` waits for the node to appear in the hub's peers.
3. If sponsorship is configured, the desk sends the node a one-time testnet deposit (default 200 CKB). This covers the ~100 CKB that fnn's auto-accept locks on the accepting side.
4. The hub opens a private channel to the node (default 500 CKB, `public: false`), with a forwarding fee (`PERBYTE_HUB_FEE_PPM`). That fee is the operator's cut, on top of the buyer/sharer spread.
5. Once the channel is ready, the session gets a hop hint (hub pubkey + channel outpoint). The paymaster passes it in `send_payment`, because the graph never learns of private channels. Only then does the sharer receive traffic.

Each step goes to the extension as a `liquidity` message, and the popup shows it with explorer links. A reconnect reuses the channel: there is no second deposit and no second open.

## Safety on the sharer's side

- Requests use `credentials: "omit"`: the sharer's cookies and logins never go into a buyer's request.
- `checkFetchUrl` (shared by all three sides) allows https on port 443 to public DNS names only. It refuses IP literals, localhost/LAN suffixes and URLs with credentials.
- **LAN guard.** The extension resolves the host over DNS-over-HTTPS and refuses any name that points to a private address. It checks again on the final host after redirects, before relaying a byte. The desktop agent connects only to the address it checked.
  - Chrome's webRequest does not report an extension's own fetches, so the browser cannot see which IP actually answered.
- The switch, hours, daily cap and blocked categories behave as in the desktop agent. Cash-out closes the channel straight to an address the sharer enters.

## Run it

```powershell
npm install
npm run build -w @perbyte/sharer-extension          # dist/ → chrome://extensions → Load unpacked
$env:PERBYTE_GATEWAY_URL="https://<your-domain>"; npm run build -w @perbyte/sharer-extension
npx tsx apps/sharer-extension/e2e/smoke.ts          # real extension in headless Chrome against a local gateway
npm test                                            # includes apps/gateway/test/localview.test.ts
```

Server (deploy/): the hub gets a WebSocket listener (`FNN_WS_ADDR`, port 8239). Caddy serves it as `wss://fiber.<domain>`. Set `PERBYTE_HUB_WSS_ADDR=/dns4/fiber.<domain>/tcp/443/wss/p2p/<hub peer id>` in `deploy/.env`. For sponsorship, also set `PERBYTE_SPONSOR_KEY_FILE`, pointing at a separate testnet key inside the gateway data volume.

## What has been verified

- **Offline:** `npm test`, 52 tests with Fiber, hub and IP lookup faked.
  - Fetch jobs through the desktop agent, with ticks paid.
  - Sandbox limits; buyer billing and allowlist; routing by verified exit.
  - Sponsorship → channel → hop hint → traffic only after ready; reconnect reuses the channel.
  - The preview's CSP.
- **Real Chrome, local gateway** (`e2e/smoke.ts`): the fiber-js node starts in about 2 s; LocalView fetches example.com and ipinfo.io through the extension.
- **Real Chrome against the deployed gateway on Fiber testnet** (`e2e/live.ts`, 18 Dec 2026):
  - The extension's node dialled the hub over `wss://fiber.<domain>`.
  - The gateway sponsored its deposit (tx `0xd2839e61…de3d`, 200 CKB).
  - The hub opened a private 500 CKB channel (funding tx `0x5cb697af…4018`), ready **84 s** after the extension started. A reconnect reused it in 3 s.
  - The gateway verified the exit as IN (a home broadband ISP).
  - LocalView fetched three Wikipedia pages (3.3, 2.1 and 2.8 MB, 3–6 s each) through the browser.
  - The gateway paid **11 one-MiB ticks** gateway → hub → browser over the private channel, using a hop hint. The sharer's side of the channel went from 0 to 0.11 CKB.

Three fnn 0.10.1 details this run settled:
- `HopHint.channel_outpoint` is the hex string `list_channels` prints, not an object.
- `HopHint.pubkey` is the hub, the node that forwards into the private channel.
- fnn refuses hop hints unless the invoice was created with `allow_trampoline_routing: true` ("invoice does not support hop hints"). The extension sets it.

The paymaster also holds a browser sharer's invoices until its channel is ready, instead of failing them with "no path found".

## Known limits

- **LAN guard.** It cannot see intermediate redirect hops. It also cannot stop DNS rebinding between the DoH answer and Chrome's resolver. Buyers are reviewed and limited to their allowlist, and the sandbox only fetches a fixed list of large public sites.
- **Keys.** The node keys sit in the extension's localStorage (exportable). They are not derived from a passkey.
- **No watchtower.** The browser node runs none and uses fnn's default `commitment_delay_epoch`. Sharers should cash out from time to time.
- **Exit verification** uses a third-party IP database (ipinfo.io by default).

## Buyer Fiber wallet ("pay only for the bytes you get", testnet)

When `PERBYTE_BUYER_WALLET=1` is set on the gateway (off by default, testnet only), `/localview` offers a third payment mode alongside the free sandbox and prepaid buyer accounts: paying per MiB directly from an in-browser Fiber wallet (`apps/web/wallet/entry.ts`, bundled by esbuild into `public/wallet/wallet.js` and lazy-loaded on click so Vite never processes `fiber-js`).

- **How it works:**
  1. The site sends `Cross-Origin-Opener-Policy: same-origin` and `Cross-Origin-Embedder-Policy: credentialless` (and `/api/localview/view/*` sends matching `COEP: credentialless` / `CORP: same-origin`) so `fiber-js` has `SharedArrayBuffer` and WebAssembly without breaking LocalView preview iframes.
  2. Clicking **Pay with my own Fiber wallet (testnet)** creates a random testnet keypair in `localStorage` (exportable as JSON backup), starts `fiber-js` under a separate `/perbyte-buyer` IndexedDB store, requests testnet CKB once per visitor/day via `POST /api/wallet/fund`, connects to the hub over `hubWss`, and opens a private testnet channel to `hubPubkey` (falling back to `POST /api/wallet/accept` if the hub does not auto-accept).
  3. Before fetching a sandbox-list URL, `POST /api/localview/order` creates `ceil(maxBytes / 1 MiB)` **hold invoices** per country (`new_invoice` with `payment_hash` and no `payment_preimage`, 2 min expiry). The wallet pays them using `trampoline_hops: [hubPubkey]` (with `hop_hints` fallback); held payments remain `Inflight`.
  4. `POST /api/localview/order/:id/run` verifies every invoice is `Received`, runs `LocalView.fetch` in `"wallet"` mode (sharers are still paid per MiB by the paymaster), calls `settle_invoice` for the first `min(N, ceil(bytes / 1 MiB))` chunks, and calls `cancel_invoice` on the rest so unused MiB refund immediately. A failed fetch cancels all locked invoices, and a background sweeper cancels any unrun order after 60 s.
  5. The UI shows each chunk's state (`Locked → Paid` or `Locked → Refunded`), payment hash, preimage, and a browser **Verify** button checking `sha256(preimage) == paymentHash`.

- **Environment variables (gateway):**
  - `PERBYTE_BUYER_WALLET` (`0` by default; `1` enables the feature on testnet and refuses mainnet `Fibb`)
  - `PERBYTE_BUYER_WALLET_FUND_CKB` (default `500`, testnet CKB sent once per visitor/day by `POST /api/wallet/fund`)
  - `PERBYTE_BUYER_WALLET_CHANNEL_CKB` (default `300`, size of the buyer→hub private channel)
  - `PERBYTE_BUYER_WALLET_DAILY_CAP` (default `20`, global daily cap on sponsored buyer wallet fundings)
  - `PERBYTE_BUYER_WALLET_ORDERS_PER_HOUR` (default `30`, per-visitor order rate limit)
  - `PERBYTE_BUYER_WALLET_SWEEP_MS` (default `60000`, cancels unrun orders after this delay)

- **Not done yet:**
  - Live browser-to-hub E2E run on public Fiber testnet confirming real `fnn` 0.10.1 trampoline hold-invoice settlement and cancellation latency from a fresh Chrome profile (unit/integration tests cover the full gateway hold-invoice flow with `FakeFiberNetwork`, and the browser build + COOP/COEP isolation + lazy wallet load are verified locally).
  - In-UI cash-out button to cooperatively close the buyer's channel back to a chosen testnet CKB address, and key import / passkey backup.

