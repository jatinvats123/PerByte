# Technical overview

How PerByte moves bytes and money. Feature-level detail lives in the other docs:
- [Browser sharer and LocalView](browser-sharer-and-localview.md)
- [Receipts and rulebooks](receipts-and-rulebooks.md)
- [The pilot](pilot.md)

## Parts

| Part | Where | Role |
|---|---|---|
| Gateway | `apps/gateway` | Buyers' entry (LocalView and HTTP CONNECT proxy), sharer tunnels, the paymaster, receipts, the pilot API. Runs its own Fiber node (fnn 0.10.1). |
| Hub | fnn node next to the gateway | Opens private channels to sharers and forwards payments into them. |
| Desktop agent | `apps/sharer-agent` | A sharer running Node and its own fnn. |
| Browser extension | `apps/sharer-extension` | A sharer with fiber-js running in an offscreen document. No install beyond the extension. |
| Web | `apps/web` | Landing, LocalView, `/network`, `/live`, buyer console. |
| Protocol | `packages/protocol` | Tunnel messages, rulebook cell format, receipt Merkle tree. |

## The money loop, per MiB

1. A sharer connects its tunnel and agrees terms: price per tick and tick size (1 MiB).
2. Its node sends the gateway one invoice per MiB in advance. The paymaster checks each invoice's amount, hash and currency, and the sharer's **PayGuard** counts the bytes actually relayed.
3. When relayed bytes cross a tick, the paymaster pays that invoice: gateway → hub → sharer.
   - **Browser sharers** sit behind a private hub channel the network graph doesn't know about, so the payment carries a hop hint.
   - **Trampoline fallback:** if fnn refuses the hint ("no path found"), the gateway pays through the hub as a trampoline from then on. fnn persists a failed hop into a private channel for hours, so this matters.
4. The sharer releases the preimage. The preimage is the receipt.
5. A few ticks are prepaid so the stream never waits. If payments stop, the sharer cuts the stream ("cut: unpaid"), so it is never owed more than about one tick.

Payments to one sharer go out one at a time: concurrent payments on one channel queue on its commitment rounds and each takes seconds.

## Zero-setup channels for browser sharers

1. The gateway's sponsor wallet sends the new node a deposit.
2. The extension dials the hub over `wss://fiber.<domain>`.
3. The hub opens a private 500 CKB channel to it.
4. The paymaster holds invoices until that channel is `ChannelReady`.

See `apps/gateway/src/liquidity.ts` and `sponsor.ts`.

## Trust layer on CKB

- **Rulebook cell (`PBP1`):** the sharer's own limits: daily cap, hours, timezone, refused uses. The gateway re-reads them every minute and records which cell each stream ran under.
- **Receipts:** every payout with its preimage. Every hour, the day's Merkle root is anchored in a `PBR1` cell.
- **Verification:** `npm run verify` and the `/live` page rebuild the trees and compare them against CKB.

## Routing and failover

- **Score:** sharers are scored over 7 days on finished streams, settled payments and connection stability, and new streams go to the best-scoring free sharer.
- **LocalView failover:** a download moves to up to 3 sharers within 45 s, resuming with `Range` and `If-Range` when the body is not compressed.
- **Proxy CONNECT:** retries up to 3 sharers before the first byte.

## Things fnn 0.10.1 taught us

- `HopHint.channel_outpoint` is the hex string `list_channels` prints, and `HopHint.pubkey` is the hub.
- Hop hints need invoices made with `allow_trampoline_routing: true`.
- Payment history is persisted. A failed hop into a private channel is recorded with amount 0 and recovers on a 30-minute time constant, so a 0.01 CKB payment stays unroutable for about 7 hours. No RPC clears it, so the trampoline fallback works around it.
- "No route yet" comes back as an RPC error, not a failed payment. The paymaster retries it with backoff.
