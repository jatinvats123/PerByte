# What is real, what is not (yet)

PerByte runs on CKB testnet and Fiber testnet. This page separates what has been shown working on the live network from what is limited, mocked or unproven. The details behind each claim are in [`docs/`](docs) and [`evidence/`](evidence).

## Shown on the live testnet

- **Per-MiB Fiber payments:** gateway → hub → home sharer, one payment per MiB relayed, to a desktop agent and to the browser extension's own in-browser Fiber node. 465 receipts so far, each with its preimage.
- **Zero-setup browser sharer:** the gateway sponsors the deposit and the hub opens a private 500 CKB channel. Ready in 84–141 s.
- **Trust layer on CKB:** sharers' rulebook cells are enforced by the gateway. Daily Merkle roots of all receipts are anchored on CKB, and `npm run verify` or the `/live` page re-checks them.
- **Failover:** a download moves to another sharer when one drops. Shown live with two browsers in India.
- **Exit country:** checked from the sharer's real exit IP, not from what the sharer declares.

## Limited or mocked

- **Testnet only.** No mainnet run yet. The price (0.01 CKB per MiB) is a testnet price; the planned launch price is $0.50/GB to sharers.
- **Buyer money is custodial.** LocalView's free sandbox is paid by the operator, and buyer keys use a prepaid balance held by the gateway. A non-custodial buyer wallet with hold invoices is being built behind a flag.
- **One hub, in Sydney.** It is a single point of failure, and it is far from the sharers in India. That distance is why pilot hypothesis H1 (99% of payments under 1 s) fails: median 613 ms, 86.8% under 1 s.
- **Extension install** needs Chrome's developer mode. It is not in the Chrome Web Store.
- **Compressed pages** (gzip) restart on failover instead of resuming, because byte offsets don't match between two browsers.

## Not proven

- **Distinct people.** The network can show distinct Fiber nodes, channels, exit networks and countries. It cannot prove they are different humans.
- **Outside users.** At the time of writing, the only counted sharer is the team's own. Automated test sharers are excluded from every number. See `/network` for the current count.
- **That every payout is published.** A gateway could leave receipts out. That would only hide money already paid, and each sharer's own node shows what it received.
- **Retention (H4).** It can't be judged until the first sharers reach day 7 (24 Dec 2026).
- **Withdraw.** The extension's "Withdraw my earnings" (cooperative channel close to a testnet address) is built, but no recorded run exists yet.
- **Not yet live:** settling payouts left "sending" after a restart, and sending each sharer's tick payments one at a time. Both are tested offline only.

## Safety limits

- The extension's LAN guard cannot see intermediate redirect hops or stop DNS rebinding. Buyers are reviewed and limited to allowlists, and the sandbox fetches only a fixed list of public sites.
- Browser node keys live in extension storage (exportable), and the browser node runs no watchtower, so sharers should withdraw from time to time.
- Exit-country checks depend on a third-party IP database.
