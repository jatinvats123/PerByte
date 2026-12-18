# PerByte Share

**Share the home internet you aren't using and get paid for every megabyte, about a second after it moves, over [Fiber Network](https://www.fiber.world/).**

[Live site](https://52-65-209-103.sslip.io) · [Demo video](https://youtu.be/TF2HQ_bbHcU) · [Try LocalView](https://52-65-209-103.sslip.io/localview) · [Receipts](https://52-65-209-103.sslip.io/live) · [Live pilot numbers](https://52-65-209-103.sslip.io/network) · [What's not proven yet](NOT-VERIFIED.md)

Built by **Team Code Hackers** for the *Show Me the Use Case* Fiber hackathon. Everything runs on CKB and Fiber **testnet**.

![PerByte landing page, with live numbers from the gateway](docs/images/landing.jpg)

## In short

PerByte pays people for sharing their spare home bandwidth, one Fiber payment for every MiB, straight into a channel they own. There's no $20 payout minimum, no balance sitting in our account and nothing for us to freeze. Businesses that need to see the web the way real people in another country see it (ad checks, local prices, app testing) get traffic from people who said yes, and pay only for the bytes they use.

## Demo video

**[Watch the demo](https://youtu.be/TF2HQ_bbHcU)**

It follows one sharer and one business from start to finish and shows each Fiber payment as it lands. What is still mocked is listed on the last card of the video.

## Try it in two minutes

You need nothing installed for steps 1 to 3.

1. **See a page from a home connection in India.** Open [LocalView](https://52-65-209-103.sslip.io/localview), click the **Wikipedia** preset, keep **India** selected and press **Fetch**. You get the page as that connection saw it (scripts off), the exit the gateway checked, the time to first byte, the size and the cost. The free sandbox is paid by us (30 fetches a day per visitor, public sites only).
   - The India sharer is our own home connection, so it's online when we are. When no sharer is online, LocalView shows recent recorded fetches, labelled **Recorded**.
   - **Payouts to this sharer are failing right now.** The hub force-closed its channel on 17 Dec (see [Known limitations](#known-limitations)), so it relays on its 1 MiB of credit and isn't paid. The 479 payments that did settle are on the Receipts page.
2. **Check that sharers really got paid.** Open [Receipts](https://52-65-209-103.sslip.io/live) and press **Verify in this browser**. Your browser hashes every preimage and compares each day's Merkle root with the cell on CKB. On 18 Dec it showed 479 of 479 preimages valid and 4 of 4 roots matching.
3. **See how the pilot is doing, failures included.** [Network](https://52-65-209-103.sslip.io/network) judges four hypotheses live from the gateway's own records. One of them is failing, and we explain why [below](#proof-and-numbers).
4. **Share your own connection (optional, about 5 minutes).** Download the [extension zip](https://52-65-209-103.sslip.io/downloads/perbyte-sharer-extension.zip), unzip it, open `chrome://extensions`, turn on **Developer mode**, click **Load unpacked** and pick the folder. Switch sharing on in the popup. A Fiber node starts inside Chrome, we sponsor a one-time testnet deposit, and our hub opens a 500 CKB channel to you. On our live runs that took 84 to 141 seconds. After that you're paid per MiB for anything relayed through you.
5. **Pay as a buyer from your own Fiber wallet (experimental).** On LocalView, **Pay with my own Fiber wallet (testnet)** starts a wallet in the tab, locks up to 4 MiB with hold invoices, settles only the MiB that arrived and refunds the rest. It's deployed but we haven't finished a full live run of it yet, so treat it as a preview.

![Receipts page after "Verify in this browser"](docs/images/receipts-verified.jpg)

## Why we built it

I (Jatin) tried bandwidth-sharing apps like Honeygain about six months ago. The idea is great: your Wi-Fi sits idle most of the day, so let it earn. In practice you get around 10 cents a GB, you can't withdraw until you reach $20, so the money sits in their account for months, and reviews are full of banned accounts and payouts that don't work in some countries. Meanwhile businesses pay somewhere between $1 and $8 per GB for exactly this traffic.

The business side has its own problem. A lot of residential traffic comes from apps where people never really agreed to share, so honest companies need a clean source.

If my connection is being used every second, I should be paid every second. Card rails and on-chain fees can't move a fraction of a cent per megabyte. Fiber can, and that's where PerByte started.

## What it does

**For sharers**
- Install the Chrome extension and switch it on. No crypto to buy and no node to set up: we cover the first deposit and open the payment channel.
- Get paid for every MiB, into your own channel, as it happens. If a payment doesn't arrive, your side cuts the traffic within 5 seconds, so you're never owed more than about 1 MiB.
- Set a daily cap and sharing hours, block uses you don't like, and see which sites went through your connection. You can write those limits to a CKB cell under your own key, and the gateway has to follow them.
- People who already run a Fiber node can use the desktop agent instead.

**For businesses**
- Apply on the site. A person reviews each business and approves a short list of sites it may reach.
- Top up with a Fiber invoice, then use a normal HTTPS proxy, routed by country. You pay per byte.
- Or use LocalView in the browser to look at a page from one or two countries side by side.

**For everyone**
- Every payment comes with its preimage as a receipt. Each day's receipts are rolled into a Merkle root that we anchor on CKB, and anyone can re-check it.

## How it uses Fiber

Fiber is the reason this can work at all. One MiB at our planned launch price is worth about $0.0005. Only a payment channel network can pay that much, that often, with fees below the payment itself.

```mermaid
flowchart TB
    buyer[Business or LocalView visitor] -->|HTTPS proxy or API| gw[PerByte gateway]
    gw -->|WebSocket tunnel| sharer[Home sharer: Chrome extension or desktop agent]
    gw -->|one Fiber payment per MiB| hub[Hub, our LSP]
    hub -->|private channel| sharer
    gw -->|daily receipt root| ckb[(CKB testnet)]
    sharer -->|rulebook cell| ckb
```

**The money loop, per MiB**

```mermaid
sequenceDiagram
    participant B as Business
    participant G as Gateway and its Fiber node
    participant H as Hub
    participant S as Sharer and its own Fiber node
    S->>G: terms, plus one invoice per MiB in advance
    B->>G: request through the proxy or LocalView
    G->>S: request over the tunnel
    S-->>G: bytes fetched from the home connection
    loop every MiB relayed
        G->>H: pay the sharer's invoice
        H->>S: forward over the sharer's channel
        S-->>G: preimage, which is the receipt
    end
    Note over S: no payment within 5 s and the sharer cuts the stream
    G-->>B: the bytes
```

1. The sharer's own node makes one invoice per MiB. The gateway checks each invoice's amount, hash and currency.
2. Both sides count bytes on their own. A tick only counts once the **sharer's** node reports the invoice Paid, so neither side has to trust the other.
3. Three ticks are prepaid so traffic doesn't stall, and one tick of credit is allowed. No byte flows beyond paid ticks plus that credit.
4. Payments to one sharer go out one at a time. Concurrent payments on one channel queue on its commitment rounds and each takes seconds.

**Browser sharers with zero setup.** The extension runs a full Fiber node in Chrome with `@nervosnetwork/fiber-js`. It dials our hub over `wss://fiber.<domain>`, our sponsor wallet sends it a one-time testnet deposit, and the hub opens a private 500 CKB channel to it. Because the network graph doesn't know about private channels, every payment carries a hop hint. If fnn refuses the hint, the gateway pays through the hub as a trampoline from then on.

**Buyers who keep their own money (experimental).** With `PERBYTE_BUYER_WALLET=1`, the gateway creates one hold invoice per MiB. The buyer's in-browser wallet pays them, the money is locked but not taken, and after the fetch the gateway settles only the MiB that were delivered and cancels the rest. Nobody holds the buyer's balance.

**CKB as the trust layer.**
- *Rulebook cell (`PBP1`)*: a sharer's daily cap, hours and refused uses, under the sharer's own key. The gateway re-reads it every minute and refuses streams that would break it.
- *Receipt root (`PBR1`)*: every hour, the day's receipts are hashed into a Merkle root and anchored on chain.
- `npm run verify` and the Receipts page rebuild both from scratch and compare them with CKB.

**Things fnn 0.10.1 taught us** (details in [docs/TECHNICAL.md](docs/TECHNICAL.md)):
- Hop hints only work on invoices made with `allow_trampoline_routing: true`.
- fnn saves failed hops to disk. A failed hop into a private channel left a 0.01 CKB payment unroutable for about 7 hours, and no RPC clears it. That's why we added the trampoline fallback.
- fnn force-closes a channel when the peer doesn't answer a channel message within 30 seconds. A browser that closes mid-update loses its channel this way. See [Known limitations](#known-limitations).

## What works and what doesn't yet

| | Status |
|---|---|
| Per-MiB Fiber payments, gateway → hub → home sharer, to a desktop node and to the in-browser node | Worked live on testnet (479 receipts). Our desktop sharer has been unpaid since the hub force-closed its channel on 17 Dec |
| Sharer cuts traffic when not paid (never more than about 1 MiB unpaid) | Working, measured live (H2) |
| Zero-setup browser sharer: sponsored deposit, hub opens the channel | Working live, 84 to 141 s to ready |
| LocalView with verified exit country | Working live |
| Failover: a download moves to another sharer if one drops | Working live with two browsers in India |
| Business sign-up, review, API keys, Fiber top-ups, HTTPS proxy with allowlists | Working |
| Rulebook cells and receipt roots on CKB, plus `npm run verify` | Working live |
| Recorded LocalView fetches when no sharer is online | Working |
| Buyer pays from own Fiber wallet with hold invoices | Built and deployed, tested offline, **no full live run yet** |
| Withdraw from the extension (cooperative channel close) | Built, **not yet shown on chain** |
| Free LocalView sandbox | Real Fiber payments to the sharer, but **we pay for them**, not the visitor |
| Prepaid buyer balance | **Custodial**: held by the gateway (the hold-invoice wallet above is the fix) |
| Prices | **Testnet prices**: 0.01 CKB per MiB to sharers, 0.03 CKB per MiB from buyers |

The full list, with sources for each claim, is in [NOT-VERIFIED.md](NOT-VERIFIED.md).

## Proof and numbers

Read from the live gateway on 18 Dec 2026. Automated test sharers are left out of the pilot numbers.

- **479 receipts**, 4.79 CKB paid to sharers, 0.0054 CKB in routing fees. Every receipt has its preimage.
- **4 receipt roots** anchored on CKB, all matching the receipts.
- **Failover:** of 18 LocalView fetches in the last 7 days, 4 lost their sharer mid-download and 3 of those finished on another one.
- **First local test** (before deploying): 139 MiB relayed, 138 of 138 payments landed, typical payment about 316 ms. When we stopped paying on purpose, the sharer cut traffic within 5 seconds.

**Pilot hypotheses** (set before the pilot, judged at [/network](https://52-65-209-103.sslip.io/network)):

| # | Hypothesis | Pass if | Result |
|---|---|---|---|
| H1 | Payments are fast | 99% settle under 1 s | ❌ 86.8% of 396 under 1 s, median 613 ms |
| H2 | No sharer gets stiffed | at most 1 MiB unpaid when a session ends | ✅ worst case 0.00 MiB |
| H3 | Onboarding needs no operator | 0 manual channel actions | ✅ 1 of 1 ready on its own |
| H4 | Sharers come back | 50% still sharing on day 7 | ⏳ first sharers reach day 7 on 24 Dec |

H1 fails because our hub is in Sydney and our sharers are in India, so each payment makes several long round trips. Moving the hub to Mumbai is the first item on the roadmap.

To be clear about the sample: the one counted sharer is our own desktop agent. We have no outside sharers yet.

**On chain** ([CKB testnet explorer](https://testnet.explorer.nervos.org)):

| What | Transaction |
|---|---|
| Receipt root, 17 Dec (381 receipts) | [`0x2885afff…a3a2`](https://testnet.explorer.nervos.org/transaction/0x2885afffa9cf070263712f53a39dce03cf3b06eebb531c0eabc1fa6f408ea3a2) |
| Rulebook cell, browser sharer A | [`0x8f1b5967…0c59`](https://testnet.explorer.nervos.org/transaction/0x8f1b59671dc49a8ab374b906c343dc71f220e5a7ff823938b5d363679b8e0c59) |
| Sponsored deposit, browser sharer B | [`0x38ae064d…7a1f`](https://testnet.explorer.nervos.org/transaction/0x38ae064d33f738f276ca98421fa7a5443cf54a0ebd74c1fa1dd38e33597f7a1f) |
| Hub opens a 500 CKB channel to browser sharer B | [`0x50814d5a…a3b3`](https://testnet.explorer.nervos.org/transaction/0x50814d5a2767b9bf4ca9e6ce9fd619e1fa42a1d262e350b93e8fa851d832a3b3) |
| Hub force-closes browser sharer B's channel (the known failure) | [`0xde732ba6…ef80`](https://testnet.explorer.nervos.org/transaction/0xde732ba6f26904b96980e058802dd3c1f5317027377c303272168acd2a9eef80) |

More transactions and every live run are in [evidence/](evidence/README.md) and [docs/pilot.md](docs/pilot.md).

## Who it's for

**Sharers:** households and students with home Wi-Fi that sits idle most of the day, starting in India where we are. Many have already tried apps like Honeygain and quit over the payout limit. What they want is to be paid quickly, even for small amounts, and to know what their connection is used for.

**Buyers:** ad verification teams, online stores checking prices in other countries, and teams testing apps from real home connections. They need local traffic from people who agreed to share it, and to pay only for what they use.

**Not for:** anyone who won't tell us who they are, or who wants to log into other people's accounts, run bots, send spam or scrape personal data. It's also not a VPN for unblocking content.

| | Typical bandwidth-sharing app | PerByte |
|---|---|---|
| When you're paid | after a $20 minimum, often months later | every MiB, about a second after it moves |
| Where your money sits | in the app's account | in your own Fiber channel |
| What you earn | around $0.10 per GB | planned $0.50 per GB |
| What you can see | very little | which sites used your connection |
| Who buys the traffic | often unclear | businesses we reviewed, limited to approved sites |

**Market.** Reports put the residential proxy market anywhere from $120 million to $3.6 billion a year. We use $1 billion as a working number. Verified businesses wanting home traffic from India and Asia might be 10% of that ($100 million). Our three-year target is 1% of that, about $1 million a year, which is roughly 2,800 sharers sharing 20 GB a month each. These are assumptions, not research with users. We haven't done proper interviews yet. When Jatin showed it to friends in India, the first reaction was surprise that this kind of earning exists at all, so our pitch has to explain the idea in one line before anything else.

**Business model.** We keep the gap between what buyers pay and what sharers get. On testnet it's 0.03 CKB in and 0.01 CKB out per MiB. At launch the plan is $1.50 per GB from buyers (the cheap end of the market) and $0.50 per GB to sharers. One sharer doing 20 GB a month brings in $30, with $10 going to them. One business using 200 GB a month spends about $3,600 a year, and about $2,400 is left after paying sharers. Costs are servers, gateway bandwidth, the CKB locked in channels, the deposits we sponsor, routing fees (under 1% on testnet), business reviews and support. There's no token and no airdrop: every payout to a sharer comes from a paying business.

**Go-to-market.**
- *Sharers:* short posts on YouTube, Instagram, Telegram and WhatsApp groups where people already look for ways to earn online, and referrals paid from our margin (a small cut of what your friends earn, not a token). Jatin goes to a lot of hackathons around India and will demo it to students at each one.
- *Businesses:* LocalView works without signing up, so a team can try it before talking to us. Then we reach out directly to ad verification and price monitoring teams.

**Risks we know about.** Misuse is the biggest: home connections can be used for bad things, so every business is reviewed, limited to an allowlist, and barred from logins, bots and spam, and sharers can refuse uses. Many Indian home internet plans don't allow reselling your connection, so we'll be upfront with sharers about that, and we'd like to work with ISPs long term. Crypto payouts in India bring the 30% tax, 1% TDS and FIU-IND registration, and we'll keep personal data to a minimum under the DPDP Act. We'd value expert advice on ISP terms, Indian crypto rules and choosing a KYC provider.

## Run it yourself

### Requirements

- **Node.js 24** and npm.
- **fnn v0.10.1** (the Fiber node), Linux portable build from the [Fiber releases](https://github.com/nervosnetwork/fiber/releases/tag/v0.10.1), unpacked so that `runtime/fnn/fnn` and `runtime/fnn/config/testnet/config.yml` exist. `runtime/` is gitignored.
  - On Windows the nodes run under WSL. If your WSL distro has no compatible glibc (for example the musl-based `docker-desktop` distro), put a glibc loader and libraries in `runtime/glibc/` and `start-nodes.sh` will use them.
- **Testnet CKB** for each local node, from the [Nervos Pudge faucet](https://faucet.nervos.org/).
- To deploy: one Ubuntu or Debian server (x86_64 or ARM64) reachable over SSH.

### Local testnet in five steps

The local network has four Fiber nodes (see `scripts/topology.ts`):

| Node | RPC | P2P | Role |
|---|---|---|---|
| gateway | 8227 | 8228 | pays sharers per MiB, issues buyer top-up invoices |
| hub | 8237 | 8238 (ws 8239) | routes payments and opens channels to sharers |
| sharer | 8247 | 8248 | receives per-MiB payments |
| wallet | 8257 | 8258 | a demo buyer wallet that pays top-ups |

```powershell
npm install
```

1. Generate node configs and keys. This prints each node's CKB address and balance. Fund them from the faucet.

   ```powershell
   npm run nodes:setup
   ```

2. Start the Fiber nodes (Linux, or WSL on Windows). Logs go to `logs/<node>.log`. The `nodes:start:wsl*` scripts in `package.json` contain an absolute path, so change it for your machine.

   ```powershell
   npm run nodes:start
   ```

3. Open the channels in the topology. It's safe to run twice.

   ```powershell
   npm run nodes:bootstrap
   ```

4. Start the gateway, a sharer and the website, each in its own terminal:

   ```powershell
   npm run gateway
   ```

   ```powershell
   npm run sharer
   ```

   ```powershell
   npm run web
   ```

   The API is on `http://127.0.0.1:8080`, the buyer proxy on `127.0.0.1:8890`, the website on `http://localhost:5173`, and the sharer agent's local control page on `127.0.0.1:7777`.

5. Create a test buyer, top it up from the wallet node, and push traffic so the sharer earns:

   ```powershell
   npm run dev:buyer -- --topup 200 --pattern example.com
   ```

   ```powershell
   npm run dev:traffic -- --mib 50 --parallel 3
   ```

   Buyer credentials are saved to `data/dev-buyer.json` (gitignored) and never printed. Watch the payments land on `http://localhost:5173/live`.

### The browser sharer

```powershell
npm run build -w @perbyte/sharer-extension
```

Load `apps/sharer-extension/dist/` at `chrome://extensions` → **Load unpacked**. To point it at a deployed gateway, set `PERBYTE_GATEWAY_URL` before building. Headless checks: `npx tsx apps/sharer-extension/e2e/smoke.ts` runs the real extension against a local gateway, and `e2e/live.ts` and `e2e/failover.ts` run against a deployed one.

### Tests and verification

```powershell
npm run typecheck
```

```powershell
npm test
```

`npm test` runs 74 tests (all passing on 18 Dec) with Fiber, the hub and the IP lookup faked. They cover the tunnel protocol, the tick ledger, per-MiB payment and cut-off, buyer billing and allowlists, LocalView, failover with `Range` resume, hold-invoice orders, reliability scores, pilot hypotheses, rulebooks and receipts.

To check our live ledger without trusting us or this repo's server:

```powershell
npm run verify -- --gateway https://52-65-209-103.sslip.io
```

It checks that every preimage hashes to its payment hash, that every anchored root matches the root rebuilt from the CKB cell, and that every stream routed under a rulebook kept to it.

### Deploy

`scripts/deploy.ts` deploys to one server over SSH. It installs Docker if needed, opens the firewall, streams the source over ssh and builds the images there.

```powershell
npm run deploy -- --host root@203.0.113.7 --domain perbyte.example.com
```

Without `--domain` it uses `<ip-with-dashes>.sslip.io`. Re-running updates the code and keeps `deploy/.env` on the server. The stack (`deploy/compose.yml`) is Caddy for HTTPS and `wss://fiber.<domain>`, the hub's fnn node, the gateway's fnn node and the gateway. The node services share one network namespace, so neither Fiber RPC (which has no authentication) is reachable from outside. The fnn image downloads the official v0.10.1 release and checks its checksum.

### Configuration

Settings are environment variables, checked with zod at startup. Defaults match the local topology. A server `.env` looks like this (full list in [`deploy/.env.example`](deploy/.env.example) and `apps/gateway/src/config.ts`):

```bash
PERBYTE_DOMAIN=perbyte.example.com
PERBYTE_ADMIN_TOKEN=<openssl rand -hex 32>
PERBYTE_SHARER_PRICE_PER_MIB=1000000     # shannons, 0.01 CKB
PERBYTE_BUYER_PRICE_PER_MIB=3000000      # must be above the sharer price
PERBYTE_HUB_WSS_ADDR=/dns4/fiber.perbyte.example.com/tcp/443/wss/p2p/<hub peer id>
PERBYTE_CHANNEL_FUNDING_CKB=500          # hub channel size per browser sharer
PERBYTE_SPONSOR_KEY_FILE=/app/data/sponsor.key   # testnet wallet for deposits and receipt anchors
PERBYTE_ANCHOR_EVERY_MIN=60
PERBYTE_BUYER_WALLET=1                   # optional, testnet only: hold-invoice buyer wallet
```

Other useful ones: `PERBYTE_TICK_BYTES` (default 1 MiB), `PERBYTE_PREPAY_TICKS` / `PERBYTE_CREDIT_TICKS` (3 / 1), `PERBYTE_HUB_FEE_PPM` (the operator's forwarding fee, 1000), `PERBYTE_GEOIP_URL` (the IP lookup used to verify exit country, ipinfo.io by default) and `PERBYTE_SANDBOX_FETCHES_PER_DAY` (30). The desktop agent reads `PERBYTE_GATEWAY_URL`, `PERBYTE_FIBER_RPC`, `PERBYTE_COUNTRY` and `PERBYTE_HUB_ADDR`.

Other scripts: `npm run sharer:rules -- --cap-mib 2048 --hours 8-23 --block ad_verification` publishes a desktop sharer's rulebook cell (about 97 CKB), `npm run dev:pay -- <invoice>` pays an invoice from a local node, and `npm run pilot:report -- --gateway https://<domain>` writes the pilot numbers as Markdown.

## Repository layout

```
apps/
  gateway/            API, buyer proxy, sharer tunnels, paymaster, liquidity, receipts, pilot (Hono, SQLite)
  sharer-agent/       desktop sharer next to its own fnn node
  sharer-extension/   Chrome MV3 extension with an in-browser Fiber node, plus puppeteer e2e runs
  web/                website: landing, LocalView, receipts, network, share, buyers (React 19, Vite 6, Tailwind 4)
packages/
  fiber/              typed client for the fnn v0.10.x JSON-RPC API
  protocol/           tunnel frames, tick ledger, pricing, rulebook and receipt encodings
scripts/              node setup, channel bootstrap, dev helpers, deploy, verify, pilot report
deploy/               Dockerfile, compose, Caddyfile, .env.example
docs/                 technical notes and live results
evidence/             on-chain transactions and live runs
```

Stack: fnn 0.10.1, `@nervosnetwork/fiber-js` 0.10.1, `@ckb-ccc/core` 1.25.0, Node 24 with TypeScript, Hono, WebSockets and SQLite, React 19, Docker and Caddy.

## Known limitations

- **Testnet only.** No mainnet run yet.
- **The hub force-closes channels.** fnn 0.10.1 closes a channel by force when the peer doesn't answer within 30 seconds, so a browser that closes mid-update loses its channel. The sharer's balance is paid out on chain after a delay, but until then they can't be paid, and we sponsor each node only once. This happened to our desktop sharer on 17 Dec and to both test browsers on 18 Dec.
- **One hub, in Sydney.** It's a single point of failure and too far from India, which is why H1 fails.
- **No outside users yet.** The counted sharer is ours. The network can show distinct nodes, channels and networks, but it can't prove they're different people.
- **Extension install** needs Chrome's Developer mode. It isn't in the Chrome Web Store yet.
- **Browser node keys** live in extension storage (exportable) and the browser node runs no watchtower, so sharers should cash out from time to time.
- **LAN guard.** The extension refuses names that resolve to private addresses, but it can't see intermediate redirect hops or stop DNS rebinding. Reviewed buyers and allowlists make up for that.
- **Compressed pages** restart on failover instead of resuming, because byte offsets differ between two browsers.
- **Exit-country checks** depend on a third-party IP database.

## Roadmap

1. Move the hub to Mumbai, next to our sharers, and re-measure H1.
2. Reopen a sharer's channel automatically after a force-close, and have the extension wait for in-flight payments before it goes away.
3. Finish a live run of the buyer hold-invoice wallet and the extension's Withdraw, and add both to the evidence.
4. Chrome Web Store listing, earnings shown in rupees, and referrals.
5. A proper KYC provider for businesses, then city-level targeting and audit exports for them.
6. Stablecoin pricing, then mainnet.

## Team

**Team Code Hackers**

- **Jatin** ([@jatinvats123](https://github.com/jatinvats123)): the per-MiB Fiber payment loop, gateway, browser sharer extension, LocalView, receipts and rulebooks on CKB, and deployment.
- **Shivam Mahendru** ([@shhhivam12](https://github.com/shhhivam12)): UI and UX, the buyer's in-browser Fiber wallet with hold invoices, and recorded LocalView fetches so the demo is never empty.

We'd still like to add someone for growth and partnerships, to reach sharers and business buyers.

## How we used AI

We used Claude to help with market research, parts of the code and editing these docs. We reviewed what it produced, ran it against the live testnet, and the numbers above come from our own gateway and from CKB, not from a model.

## More docs

- [docs/TECHNICAL.md](docs/TECHNICAL.md): architecture and the money loop
- [docs/browser-sharer-and-localview.md](docs/browser-sharer-and-localview.md): fetch jobs, zero-setup liquidity, sharer safety, the buyer wallet
- [docs/receipts-and-rulebooks.md](docs/receipts-and-rulebooks.md): cell layouts, Merkle receipts, verification
- [docs/pilot.md](docs/pilot.md): reliability scoring, failover and every live run
- [NOT-VERIFIED.md](NOT-VERIFIED.md): what is real, limited or unproven
- [evidence/](evidence/README.md): on-chain transactions
