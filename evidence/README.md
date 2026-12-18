# Evidence

On-chain records and test runs behind the claims in [`NOT-VERIFIED.md`](../NOT-VERIFIED.md). All transactions are on CKB testnet ([explorer](https://testnet.explorer.nervos.org)).

## On chain

| What | Transaction |
|---|---|
| Receipt root, 17 Dec 2026 (381 receipts) | [`0x2885afff…a3a2`](https://testnet.explorer.nervos.org/transaction/0x2885afffa9cf070263712f53a39dce03cf3b06eebb531c0eabc1fa6f408ea3a2) |
| Receipt root, 18 Dec 2026 (37 receipts) | [`0x24ce2c9c…9f6a`](https://testnet.explorer.nervos.org/transaction/0x24ce2c9cbb25cd35478b0ba39b608c0700dede83a6780c966291b09bdbc69f6a) |
| Receipt root, 18 Dec 2026 (84 receipts) | [`0x17a1f76d…d751`](https://testnet.explorer.nervos.org/transaction/0x17a1f76de4a301cfd9057b010a1dad56005c9b7deeb13dc17918538679cbd751) |
| Rulebook cell, browser sharer A | [`0x8f1b5967…0c59`](https://testnet.explorer.nervos.org/transaction/0x8f1b59671dc49a8ab374b906c343dc71f220e5a7ff823938b5d363679b8e0c59) |
| Rulebook cell, browser sharer B | [`0x74f33f24…c391`](https://testnet.explorer.nervos.org/transaction/0x74f33f24b5c95b0b8180faca590ff476d308c7d98b38632fa4dc733f8219c391) |
| Hub channel to browser sharer A (500 CKB) | [`0x5cb697af…4018`](https://testnet.explorer.nervos.org/transaction/0x5cb697af5cb064d899ec08b8cc645eefb14ed8febae7178fc0d76baae8bc4018) |
| Sponsored deposit, browser sharer B | [`0x38ae064d…7a1f`](https://testnet.explorer.nervos.org/transaction/0x38ae064d33f738f276ca98421fa7a5443cf54a0ebd74c1fa1dd38e33597f7a1f) |
| Hub channel to browser sharer B (500 CKB) | [`0x50814d5a…a3b3`](https://testnet.explorer.nervos.org/transaction/0x50814d5a2767b9bf4ca9e6ce9fd619e1fa42a1d262e350b93e8fa851d832a3b3) |

Live totals at the time of writing (`GET /api/live`): 465 receipts, 4.65 CKB paid to sharers, 0.00533 CKB in routing fees, 2,475 streams.

## Live runs (18 Dec 2026)

| Run | Result | Write-up |
|---|---|---|
| Browser sharer against the deployed gateway | Node dialled the hub, deposit sponsored, channel ready in 84 s, 11 MiB paid | [browser-sharer-and-localview.md](../docs/browser-sharer-and-localview.md#what-has-been-verified) |
| Rulebook and receipts | Rulebook enforced within a minute; `npm run verify`: 418/418 receipts, 2/2 anchors | [receipts-and-rulebooks.md](../docs/receipts-and-rulebooks.md#verified-on-fiber-testnet-18-dec-2026) |
| Failover, two browsers in India | Sharer B shut down mid-download; A finished the 3.3 MB page and was paid 4 MiB | [pilot.md](../docs/pilot.md#live-on-fiber-testnet-18-dec-2026) |
| Unpayable sharer after a mid-payment drop | Cause found in fnn's persisted route history; trampoline fallback deployed; B then paid 7 ticks | [pilot.md](../docs/pilot.md#live-on-fiber-testnet-18-dec-2026) |

## Reproduce

- `npm test`: the offline suite, with Fiber, hub and IP lookup faked.
- `npm run verify -- --gateway https://52-65-209-103.sslip.io`: re-checks every receipt and anchor against CKB.
- `npm run pilot:report -- --gateway https://52-65-209-103.sslip.io`: the pilot numbers as Markdown.
- `LIVE_GATEWAY=… npx tsx apps/sharer-extension/e2e/failover.ts`: the two-browser failover run (needs two funded extension profiles).
