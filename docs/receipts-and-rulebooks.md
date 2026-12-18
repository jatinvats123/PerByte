# Receipts and rulebooks on CKB

PerByte's trust layer. Fiber moves the per-MiB payments, and CKB holds two kinds of record that the operator cannot quietly edit:

- **Rulebook cells.** Each sharer's limits, written under the sharer's own key. The gateway must obey them.
- **Receipt roots.** The Merkle root of each day's payments, anchored by the operator wallet.

Anyone can check both, either on `/live` in a browser or with `npm run verify`.

## Rulebook cell (`packages/protocol/src/rulebook.ts`)

A 36-byte cell under the sharer's lock (about 97 CKB):

| bytes | field |
|---|---|
| 0–3 | `PBP1` |
| 4–23 | node id: first 20 bytes of sha256(the sharer's Fiber node pubkey) |
| 24–27 | daily cap, MiB per local day (0 = none) |
| 28–31 | allowed local hours, one bit per hour (0 = any) |
| 32–33 | UTC offset in minutes (i16) |
| 34–35 | refused uses, one bit per category |

**Who writes it**
- The browser extension writes it once its hub channel is open, and rewrites it about 15 s after the sharer changes a limit. The popup shows "Your rules on CKB" with a link to the cell.
- A desktop sharer runs `npm run sharer:rules -- --cap-mib 2048 --hours 8-23 --block ad_verification`.

**How the gateway enforces it** (`apps/gateway/src/rulebooks.ts`)
- It looks up the newest `PBP1` cell under the lock the sharer declared in `hello`. The browser sends its CKB lock; the agent sends its node's funding lock.
- It ignores a cell that names a different node, so no one can impose rules on someone else's node.
- It re-reads the chain every minute.
- `SharerSession.accepts()` refuses a stream that the cell forbids:
  - a refused category;
  - outside the sharer's hours;
  - once that day's closed streams have reached the cap.
- Each stream row stores the cell (`tx_hash:index`) it was routed under.

## Receipts (`packages/protocol/src/receipts.ts`, `apps/gateway/src/receipts.ts`)

**Proof of payment**
- When a payout settles, fnn returns the **preimage** to the gateway (`payment_preimage`).
- sha256(preimage) = payment hash proves that the sharer's node released it, and a node only does that once it has been paid.
- Older payouts, or ones where fnn's answer lacked the preimage, are filled in from `get_payment`.

**Merkle tree**
- Leaf = sha256(`0x00` | hash | preimage | amount u128 | sharer pubkey | settled ms).
- Node = sha256(`0x01` | left | right).
- Order: by settled time, then by hash.

**Anchor cell**
- 60 bytes: `PBR1` | day | covers-up-to | count | total | root.
- The operator wallet (`PERBYTE_SPONSOR_KEY_FILE`) keeps **one** live anchor cell. Each anchor spends the previous one, so the history is the chain of transactions.
- Anchors run every `PERBYTE_ANCHOR_EVERY_MIN` minutes (default 60), or through `POST /api/admin/anchor`.
- An anchor covers receipts up to 2 minutes ago. It waits while any receipt in its range still lacks a preimage.

## Public API

| endpoint | what |
|---|---|
| `GET /api/live` | totals, latest receipts, anchors, online sharers with their rulebook |
| `GET /api/live/receipts?day=yyyymmdd&upTo=&after=` | every receipt, paged |
| `GET /api/live/streams?after=` | closed streams: sharer, use, times, bytes, rulebook cell. No buyer; host only as a keyed hash |
| `GET /api/live/rulebooks` | every rulebook cell the gateway has enforced |
| `GET /api/live/proof/:paymentHash` | Merkle proof of one receipt against its anchored root |

## Verify (`scripts/verify.ts`)

```powershell
npm run verify -- --gateway https://<domain>
```

The verifier checks the following against the gateway's API and a public CKB node:

1. Every preimage hashes to its payment hash, and the totals add up.
2. Each anchor transaction on CKB holds the root recomputed from the receipts.
3. Every stream that ran under a rulebook:
   - the cell exists on chain, under the recorded lock, and names that stream's sharer;
   - the stream kept to the cell: an allowed use, inside the sharer's hours, and opened before the daily cap was reached. The cap is counted from the sharer's earlier closed streams.

The `/live` page runs checks 1 and 2 in the visitor's browser and reads the anchor transactions from `testnet.ckbapp.dev`.

## Verified on Fiber testnet (18 Dec 2026)

Real extension in headless Chrome against the deployed gateway (`apps/sharer-extension/e2e/live.ts`):
- **Rulebook cell:** the extension published its cell 12 s after its channel was ready (tx `0x8f1b5967…0c59`). The gateway enforced it within a minute: 500 MiB/day, UTC+5:30, all uses allowed.
- **Fetches:** two pages went through, 4 MiB paid. Each stream recorded the rulebook cell it ran under.
- **Preimage backfill:** on deploy, all 411 earlier payouts got their preimages from the gateway node's `get_payment`.
- **Anchors:** two committed, one per UTC day. 17 Dec has 381 receipts (tx `0x2885afff…a3a2`); 18 Dec has 37 (tx `0x24ce2c9c…9f6a`).
- **Verifier:** `npm run verify` reported 418 of 418 receipts verified (4.18 CKB), 2 of 2 anchors matching CKB, and 2 of 2 rule-governed streams compliant.
- **`/live` page:** "Verify in this browser" gave the same result, reading the anchor transactions from a public CKB node.

## What it does not prove

- **That every payout is published.** A gateway could leave receipts out. Omitting a payout only hides money already paid to a sharer, and the sharer's own node and popup show what it was paid.
- **Rulebook timing.** The gateway records which cell each stream ran under, but it re-reads the chain only every minute. A rule change takes effect up to a minute later.
- **Streams outside the log.** Streams recorded with no rulebook were routed before the sharer published one, or for a sharer that never did.
