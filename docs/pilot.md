# The pilot: reliability, failover and live hypotheses

F4 turns PerByte from one demo sharer into a network that can be measured: buyers are routed to reliable sharers, a download survives a sharer dropping, and four hypotheses set before the pilot are judged live from the gateway's own records.

## Routing by reliability (`apps/gateway/src/reliability.ts`)

Every sharer gets a score from 0 to 100 over the last 7 days:

    score = 100 × (0.45 × streams finished + 0.35 × payouts settled + 0.20 × stability)

- **Streams finished:** streams that did not end in `sharer disconnected`, a fetch error or a timeout.
- **Payouts settled:** successful Fiber payouts over all attempts.
- **Stability:** 1 / (1 + 2 × drops per online hour). A drop is a heartbeat timeout or an abnormal socket close; switching sharing off is not a drop.
- **Priors:** both ratios start at 9 in 10 with a weight of 5, so a new sharer starts at 92 and its own record takes over as it relays.

`TunnelServer.pick` keeps the hard filters (country, capability, the sharer's own rules, not paused), prefers sharers that are not busy, and then ranks by score less 15 per active stream, so load still spreads.

## Failover

**LocalView downloads** (`apps/gateway/src/localview.ts`):
- If a sharer drops mid-download, the gateway picks another sharer in the same country, up to three in all.
- The next sharer is asked for the rest only: `Range: bytes=<received>-` with `If-Range` set to the first response's strong `ETag` or `Last-Modified`.
- A `206` whose `Content-Range` starts at the right byte is appended. A `200` (the sharer or the site ignored the range, or the page changed) replaces what arrived, so two versions of a page are never spliced together.
- Every sharer is paid by its own session for the bytes it relayed.
- The result lists each leg (sharer, network, bytes, resumed-from byte, why it ended), and the LocalView page shows it.

**Buyer proxy connections** (`apps/gateway/src/proxy/server.ts`):
- If a sharer refuses or cannot reach the destination, the gateway tries up to two more before answering the buyer.
- A TLS connection that is already open cannot move to another sharer, because its bytes are end to end. The buyer's client reconnects, and the next connection goes to the best sharer left.

## Hypotheses (`apps/gateway/src/pilot.ts`, `GET /api/network/pilot`)

| # | Hypothesis | Pass if | Measured from |
|---|---|---|---|
| H1 | Per-MiB payments are fast | ≥ 99% of payouts settle in under 1 s | `payouts.latency_ms`, 7 days; pending under 50 payouts |
| H2 | A sharer is never stiffed | ≤ 1 MiB relayed but unpaid when a session ends | `sessions.bytes − ticks_paid × 1 MiB` for every ended session that relayed |
| H3 | Onboarding needs no operator | 0 manual channel actions; every sharer that stays 10+ min gets paid | first payout or a ready hub channel, per sharer. The gateway has no manual path, so a stuck sharer is a fail. |
| H4 | Sharers come back | ≥ 50% still share on day 7 | a session started 6+ days after joining. Pending until someone is 7 days in; day-1 return is shown as an early signal. |

**Cohorts:** sharers are `pilot` (default), `team` or `test`. Test sharers (automated runs) are left out of every number. Set a cohort with:

```powershell
curl.exe -X POST https://<domain>/api/admin/sharers/<pubkey>/cohort -H "Authorization: Bearer <admin token>" -H "Content-Type: application/json" -d '{\"cohort\":\"test\"}'
```

## Public pieces

| what | where |
|---|---|
| Live page: sharers and countries, payments per hour, median latency, hypotheses, reliability, feedback, downloads | `/network` |
| The pilot in one line on the landing page (replaces hard-coded claims) | `/` |
| Browser sharer, built for this deployment's gateway | `/downloads/perbyte-sharer-extension.zip`, and a "Download the extension" card on `/share` |
| Raw data, no buyer identities, IPs or visited URLs | `/api/network/export/{payouts,sessions,localview}.csv?days=1..30` |
| Feedback: rate limited, 5 an hour per visitor. Public only when the author ticks "may quote" and an admin approves. | `POST /api/feedback`, `GET/POST /api/admin/feedback` |
| Pilot report (Markdown, network names left out) | `npm run pilot:report -- --gateway https://<domain> --out docs/pilot-report.md` |

The extension popup links to `/network` and to the feedback form.

## Live on Fiber testnet (18 Dec 2026)

**Failover with two real browser sharers in India** (`apps/sharer-extension/e2e/failover.ts`):
- The second browser was new: its 300 CKB deposit was sponsored and the hub opened a 500 CKB channel. It was ready 141 s after starting.
- A 3.3 MB Wikipedia page started through browser B, and B was shut down after 1 s.
- Browser A finished the page in 4.8 s and was paid 4 times over Fiber.
- It started over rather than resuming, because the page was gzip-encoded. A browser cannot turn off decompression, so byte offsets don't match between two sharers; the gateway only resumes unencoded bodies, and the tests cover Range resume.

**First real pilot numbers** (automated test sharers excluded; the one counted sharer is the team's desktop agent):

| # | Result | Verdict |
|---|---|---|
| H1 | 86.8% of 396 payouts under 1 s · p50 613 ms · p95 3.3 s | ❌ fail |
| H2 | worst 0.00 MiB unpaid across 2 relaying sessions | ✅ pass |
| H3 | 1 of 1 ready with 0 manual channel actions | ✅ pass |
| H4 | first sharers reach day 7 on 24 Dec | ⏳ pending |

- **Why H1 fails:** a payment crosses from the server in Sydney to sharers in India, with two hops and several round trips each. The slowest payments are the three prepaid ticks the gateway sends at once whenever a sharer reconnects; they queue on the same channel and take 3 to 5 s.
- **Likely fixes:** a hub closer to the sharers, or staggering the prepaid ticks. These are not done yet.

**What the live run found and fixed:**
- **Encoded bodies:** a compressed page could have been resumed at a byte offset, splicing garbage. Encoded bodies now always start over.
- **Unpaid cut reported as complete:** a sharer that cut a stream because it was not paid ("cut: unpaid") was counted as a finished download. Now only a finished stream counts as complete, and anything else fails over or is reported as `complete: false`.
- **Declared vs verified country:** sessions stored the country the sharer declared. They now store the verified exit country (migration 6 corrects or drops older rows).

**A sharer that drops in the middle of a payment can become unpayable.** After browser B was shut down mid-payment, the gateway's Fiber node returned "no path found" for every later payment to B. This held even after a restart, while the hub showed B's channel ready and Browser A kept being paid.
- **Cause, from the fnn v0.10.1 source:**
  - When the hub cannot forward to an offline sharer, the payer's node records that hop (the hub's private channel to B) as failed with amount 0, in a payment history it saves to disk (`fiber/history.rs`).
  - The probability it gives that hop recovers on a 30-minute time constant from a 1-shannon ceiling, so a 0.01 CKB tick stays at probability 0 for about 7 hours.
  - No RPC clears the history.
- **Confirmed live:** a dry run to B by hop hint failed with "no path found"; the same payment with `trampoline_hops: [hub]` built a route (fee 5,000 shannons).
- **Fix:** the paymaster tries the hop hint first. When the node refuses it with "no path found", it pays that sharer through the hub as a trampoline from then on. The hub routes the last hop over its own channel, and fnn does not record failures beyond a trampoline against the payer's route. Covered by `e2e.test.ts` ("paid through the hub as a trampoline").
- **After deploying:** browser B carried a 3.3 MB page and was paid 7 ticks through the hub. In the next failover run, B was shut down mid-download and A finished the page and was paid 4 times.

## Rerun after the paymaster changes (18 Dec 2026, 14:25 UTC)

These runs came after the gateway restart at 12:33 UTC that put the one-tick-at-a-time paymaster live.

**Failover, rerun:** `LIVE_GATEWAY=https://52-65-209-103.sslip.io LIVE_KILL_AT=1 npx tsx apps/sharer-extension/e2e/failover.ts` **exited 0**.
- Both browsers reconnected to their existing hub channels in 3 s.
- Browser B started the 3.3 MB page and was shut down after 22 KB.
- Browser A fetched the whole page (3,307,275 bytes, `complete: true`) in 5.3 s and was paid 6 times.
- B relayed less than a MiB, so it was owed nothing. The page was gzip-encoded, so A started over instead of resuming.

**The hub force-closes a channel when a browser goes away mid-update.** About 30 s after B was shut down, the hub closed B's channel on its own ([`0xde732ba6…ef80`](https://testnet.explorer.nervos.org/transaction/0xde732ba6f26904b96980e058802dd3c1f5317027377c303272168acd2a9eef80)). A few minutes later it did the same to A ([`0xca8298f7…3e3b`](https://testnet.explorer.nervos.org/transaction/0xca8298f77b753ec124621ff1e76ab60f84bd164425f0118041ec9f76a3733e3b)), whose browser was closed 4 s after it reconnected. The team's desktop sharer lost its channel the same way on 17 Dec ([`0xb5de769f…ca54`](https://testnet.explorer.nervos.org/transaction/0xb5de769f239e71d1c1cf3172744f3494f56f4631caaee60810cf9c0d0059ca54)).
- **Cause, from the fnn v0.10.1 source:**
  - When a node sends a channel message that needs an answer (a commitment round, or the reestablish after a reconnect), it starts a timer.
  - If the peer hasn't answered within 30 s (`PEER_CHANNEL_RESPONSE_TIMEOUT`), the next `CheckActiveChannel` closes the channel by force (`fiber/channel.rs`, "inactive for a time, shutting down it forcefully").
  - For V2 channels the timer keeps running while the peer is offline, so a browser that closes mid-round loses its channel. One that stays away long enough to miss a round loses it too.
- **Effect:**
  - The sharer's balance is not lost: the closing transaction pays it out after the on-chain delay.
  - The sharer needs a new channel, opened from the hub's funds, before it can be paid again.
  - Payments to it fail with "no path found" until then. This is why every payout to the team's desktop sharer has failed since 17 Dec, and why the counted sample for H1 has not grown since.
- **Not fixed yet.** The hub has no setting for this timeout. Possible mitigations:
  - The extension switches sharing off and waits for in-flight payments to settle before the browser goes away.
  - The liquidity manager reopens a channel automatically when the hub closes one.

**Withdraw, not yet shown.** The run used `apps/sharer-extension/e2e/withdraw.ts` on browser A (`data/live-profile`), sending to A's own testnet address.
- The popup's Withdraw button switched sharing off and asked A's node to close cooperatively (0.58 CKB in the channel).
- The hub refused ("Invalid V2 shutdown state"): it had already force-closed that channel, above. No cooperative close transaction exists.
- A new channel for A did not open. A has 0 free CKB on chain, because its sponsored deposit is locked in the force-closed channel until it settles (about one epoch, around 4 h), and the gateway sponsors each node only once.
- **Two gateway bugs found on the way, fixed and deployed later on 18 Dec (not yet hit on the live network):**
  - The hub could be asked to open a channel before the browser's node finished its handshake ("feature not found, waiting for peer to send Init message"). The gateway now retries.
  - A browser that reconnected while its channel was opening never got channel setup for its new session. It now waits for the earlier attempt and then checks again.
  - Both are covered in `apps/gateway/test/localview.test.ts`.

**H1 before and after one tick at a time.** Payout latency from the gateway's `payouts` table. The change went live at 12:33 UTC; the numbers below were read at 14:40 UTC.

| Sharers | Before (to 12:33 UTC) | After (12:33–14:40 UTC) |
|---|---|---|
| Counted (team desktop agent) | 396 payouts · p50 614 ms · p95 3,275 ms · 86.9% under 1 s | **none settled**: 18 failed, "no path found" (its channel was force-closed, above) |
| Test browsers (excluded from H1) | 69 payouts · p50 1,562 ms · p95 2,695 ms · 5.8% under 1 s | 11 payouts · p50 1,149 ms · p95 1,735 ms · 9.1% under 1 s |

- `/api/network/pilot` still reports the "before" figures, because the counted sharer has had no successful payout since.
- The test-browser rows hint that the change cuts the slow tail (p95 2.7 s → 1.7 s). That is 11 payouts from excluded sharers, so it is not a verdict.
- Most of the remaining time is the trip between Sydney and India, which this change can't remove.
- A real "after" needs the desktop sharer back on a channel, or outside sharers.

## Tests

`apps/gateway/test/pilot.test.ts` covers four cases:
- **Score:** the reliability score.
- **Failover:** two sharers. The first drops after 1 MiB; the second resumes with `Range` from the exact byte. The page is byte-for-byte the original, and both sharers are paid. The test also checks the hypotheses, CSV exports and cohort exclusion.
- **Range ignored:** a sharer that ignores the range, so the page starts over.
- **Feedback:** validation, the approval gate and the rate limit.
