# What is real, what is not (yet)

PerByte runs on CKB testnet and Fiber testnet. This page separates what has been shown working on the live network from what is limited, mocked or unproven. The details behind each claim are in [`docs/`](docs) and [`evidence/`](evidence).

## Shown on the live testnet

- **Per-MiB Fiber payments:** gateway → hub → home sharer, one payment per MiB relayed, to a desktop agent and to the browser extension's own in-browser Fiber node. 465 receipts so far, each with its preimage.
- **Zero-setup browser sharer:** the gateway sponsors the deposit and the hub opens a private 500 CKB channel. Ready in 84–141 s.
- **Trust layer on CKB:** sharers' rulebook cells are enforced by the gateway. Daily Merkle roots of all receipts are anchored on CKB, and `npm run verify` or the `/live` page re-checks them.
- **Failover:** a download moves to another sharer when one drops. Shown live with two browsers in India, and passed again on 18 Dec after the paymaster changes went live (`failover.ts` exited 0).
- **Exit country:** checked from the sharer's real exit IP, not from what the sharer declares.

## Limited or mocked

- **Testnet only.** No mainnet run yet. The price (0.01 CKB per MiB) is a testnet price; the planned launch price is $0.50/GB to sharers.
- **Buyer money is custodial.** LocalView's free sandbox is paid by the operator, and buyer keys use a prepaid balance held by the gateway. A non-custodial buyer wallet (one hold invoice per MiB, settle what was delivered, refund the rest) is built behind `PERBYTE_BUYER_WALLET` and tested offline, but it has not been run on the live testnet yet.
- **One hub, in Sydney.** It is a single point of failure, and it is far from the sharers in India. That distance is why pilot hypothesis H1 (99% of payments under 1 s) fails: median 613 ms, 86.8% under 1 s.
- **Extension install** needs Chrome's developer mode. It is not in the Chrome Web Store.
- **Compressed pages** (gzip) restart on failover instead of resuming, because byte offsets don't match between two browsers.

## Not proven

- **Distinct people.** The network can show distinct Fiber nodes, channels, exit networks and countries. It cannot prove they are different humans.
- **Outside users.** At the time of writing, the only counted sharer is the team's own. Automated test sharers are excluded from every number. See `/network` for the current count.
- **That every payout is published.** A gateway could leave receipts out. That would only hide money already paid, and each sharer's own node shows what it received.
- **Retention (H4).** It can't be judged until the first sharers reach day 7 (24 Dec 2026).
- **Withdraw.** The extension's "Withdraw my earnings" (cooperative channel close to a testnet address) is built, but no run has closed a channel yet. On 18 Dec the button worked in browser A's popup, but the hub had already force-closed that channel (see below), so the cooperative close was refused. A new channel could not open, because A's deposit is locked in the force-close. See [pilot.md](docs/pilot.md#rerun-after-the-paymaster-changes-18-dec-2026-1425-utc).
- **One tick at a time** has been live since 18 Dec 12:33 UTC. Its effect on H1 is not measured yet: the counted sharer has had no successful payout since then.
- **Deployed, not yet exercised live:** a retry when the hub opens a channel before the browser's node has finished its handshake, and channel setup for a browser that reconnects while its channel is still opening. Both went live on 18 Dec and are covered by offline tests; no live run has hit either case since.

## Known failure: the hub force-closes channels

fnn 0.10.1 closes a channel by force when the peer hasn't answered a pending channel message within 30 s. A browser that closes mid-update loses its channel this way. Browser sharers A and B lost theirs on 18 Dec, and the team's desktop sharer lost its channel on 17 Dec.
- The sharer's balance is paid out on chain after a delay of about one epoch.
- Until then, a browser sharer has no free CKB to accept a new channel, and the gateway sponsors each node only once.
- So that sharer can't be paid until it gets CKB again. Details and transactions are in [pilot.md](docs/pilot.md#rerun-after-the-paymaster-changes-18-dec-2026-1425-utc).

## Safety limits

- The extension's LAN guard cannot see intermediate redirect hops or stop DNS rebinding. Buyers are reviewed and limited to allowlists, and the sandbox fetches only a fixed list of public sites.
- Browser node keys live in extension storage (exportable), and the browser node runs no watchtower, so sharers should withdraw from time to time.
- Exit-country checks depend on a third-party IP database.
