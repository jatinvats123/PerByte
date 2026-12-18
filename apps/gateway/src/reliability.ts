// Reliability score per sharer (0–100) over the last 7 days, used to route buyers to the sharers
// that stay up, finish their streams and get paid. Recomputed from the database once a minute.
//
//   score = 100 × (0.45 × streams finished + 0.35 × payouts settled + 0.20 × stability)
//
// Both ratios start from a prior of 9 in 10 (weight 5), so a new sharer starts near 92 and its
// own record takes over as it relays. Stability is 1 / (1 + 2 × drops per online hour): a drop is
// a heartbeat timeout or an abnormal socket close, not the sharer switching off.
import type { Repo, ReliabilityRow } from "./repo.ts";

export const RELIABILITY_WINDOW_MS = 7 * 86_400_000;
const PRIOR = 0.9;
const PRIOR_WEIGHT = 5;

export interface SharerReliability {
  pubkey: string;
  country: string;
  cohort: string;
  client: string | null;
  score: number;
  onlineHours: number;
  sessions: number;
  drops: number;
  streams: number;
  streamsFailed: number;
  paid: number;
  payFailed: number;
}

const smoothed = (ok: number, total: number) => (ok + PRIOR * PRIOR_WEIGHT) / (total + PRIOR_WEIGHT);

export function scoreRow(r: ReliabilityRow): SharerReliability {
  const onlineHours = Math.max(0, Number(r.online_ms)) / 3_600_000;
  const streams = Number(r.streams), streamsFailed = Number(r.streams_failed);
  const paid = Number(r.paid), payFailed = Number(r.pay_failed), drops = Number(r.drops);
  const streamOk = smoothed(streams - streamsFailed, streams);
  const payOk = smoothed(paid, paid + payFailed);
  const stability = 1 / (1 + (2 * drops) / Math.max(1, onlineHours));
  const score = Math.round(100 * (0.45 * streamOk + 0.35 * payOk + 0.2 * stability));
  return {
    pubkey: r.pubkey, country: r.country, cohort: r.cohort, client: r.client, score,
    onlineHours: Math.round(onlineHours * 10) / 10, sessions: Number(r.sessions), drops,
    streams, streamsFailed, paid, payFailed,
  };
}

/** A sharer with no record yet: both priors, full stability. */
export const NEW_SHARER_SCORE = Math.round(100 * (0.45 * PRIOR + 0.35 * PRIOR + 0.2));

export class Reliability {
  private cache = new Map<string, SharerReliability>();
  private at = 0;

  constructor(private readonly repo: Repo, private readonly refreshMs = 60_000) {}

  private refresh(now = Date.now()) {
    if (now - this.at < this.refreshMs && this.at !== 0) return;
    this.at = now;
    this.cache = new Map(this.repo.reliabilityStats(now - RELIABILITY_WINDOW_MS, now).map((r) => [r.pubkey, scoreRow(r)]));
  }

  score(pubkey: string): number {
    this.refresh();
    return this.cache.get(pubkey)?.score ?? NEW_SHARER_SCORE;
  }

  table(): SharerReliability[] {
    this.refresh();
    return [...this.cache.values()].sort((a, b) => b.score - a.score || b.onlineHours - a.onlineHours);
  }

  /** Forces the next read to recompute (after an admin change, or in tests). */
  invalidate() {
    this.at = 0;
  }
}
