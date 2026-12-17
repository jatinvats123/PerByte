import type { FiberClient } from "./client.ts";
import type { Channel, GetInvoiceResult, Hash256, InvoiceStatus, PaymentResult, Pubkey } from "./types.ts";

export interface WaitOptions {
  timeoutMs?: number;
  intervalMs?: number;
  signal?: AbortSignal;
  label?: string;
}

export class WaitTimeoutError extends Error {
  constructor(label: string, timeoutMs: number) {
    super(`timed out after ${timeoutMs} ms waiting for ${label}`);
    this.name = "WaitTimeoutError";
  }
}

export const sleep = (ms: number, signal?: AbortSignal) =>
  new Promise<void>((resolve, reject) => {
    if (signal?.aborted) return reject(signal.reason);
    const t = setTimeout(resolve, ms);
    signal?.addEventListener("abort", () => { clearTimeout(t); reject(signal.reason); }, { once: true });
  });

/** Polls `probe` until it returns a non-nullish value. Errors thrown by `probe` propagate. */
export async function waitFor<T>(probe: () => Promise<T | null | undefined | false>, opts: WaitOptions = {}): Promise<T> {
  const { timeoutMs = 60_000, intervalMs = 1_000, signal, label = "condition" } = opts;
  const deadline = Date.now() + timeoutMs;
  for (;;) {
    const value = await probe();
    if (value !== null && value !== undefined && value !== false) return value;
    if (Date.now() >= deadline) throw new WaitTimeoutError(label, timeoutMs);
    await sleep(Math.min(intervalMs, Math.max(0, deadline - Date.now())), signal);
  }
}

export const isChannelReady = (c: Channel) => c.state.state_name === "ChannelReady";
export const isChannelClosed = (c: Channel) => c.state.state_name === "Closed";
export const isPaymentFinal = (p: PaymentResult) => p.status === "Success" || p.status === "Failed";

/** Waits until a payment session is Success or Failed and returns it. */
export function waitForPayment(client: FiberClient, paymentHash: Hash256, opts: WaitOptions = {}): Promise<PaymentResult> {
  return waitFor(async () => {
    const p = await client.getPayment(paymentHash);
    return isPaymentFinal(p) ? p : null;
  }, { intervalMs: 20, timeoutMs: 90_000, label: `payment ${paymentHash.slice(0, 10)}`, ...opts });
}

/** Waits until an invoice reaches one of `statuses` (default: Paid). */
export function waitForInvoice(client: FiberClient, paymentHash: Hash256, statuses: InvoiceStatus[] = ["Paid"], opts: WaitOptions = {}): Promise<GetInvoiceResult> {
  return waitFor(async () => {
    const inv = await client.getInvoice(paymentHash);
    return statuses.includes(inv.status) ? inv : null;
  }, { intervalMs: 25, timeoutMs: 90_000, label: `invoice ${paymentHash.slice(0, 10)} → ${statuses.join("|")}`, ...opts });
}

/**
 * Waits for a ready channel with `pubkey`. Fails fast if the channel ends up Closed while opening
 * (fnn reports funding failures that way, with `failure_detail`).
 *
 * Two nodes can share several channels (one funded by each side, or more), so pass `filter`
 * to pick the right one, e.g. `(c) => !c.is_acceptor && !knownIds.has(c.channel_id)`.
 */
export function waitForChannelReady(
  client: FiberClient,
  pubkey: Pubkey,
  opts: WaitOptions & { filter?: (c: Channel) => boolean } = {},
): Promise<Channel> {
  const { filter = () => true, ...waitOpts } = opts;
  return waitFor(async () => {
    const channels = (await client.listChannels({ pubkey, include_closed: true })).filter(filter);
    const ready = channels.find(isChannelReady);
    if (ready) return ready;
    const open = channels.filter((c) => !isChannelClosed(c));
    if (open.length === 0) {
      const failed = channels.find((c) => c.failure_detail);
      if (failed) throw new Error(`channel with ${pubkey.slice(0, 10)} failed to open: ${failed.failure_detail}`);
    }
    return null;
  }, { intervalMs: 3_000, timeoutMs: 15 * 60_000, label: `channel ready with ${pubkey.slice(0, 10)}`, ...waitOpts });
}
