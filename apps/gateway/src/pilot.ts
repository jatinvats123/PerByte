// The pilot, measured live: four hypotheses set before it started, each with a pass mark, computed
// from the gateway's own records (sharers in the "test" cohort, i.e. automated runs, left out).
//
//   H1  Per-MiB payments are fast        ≥ 99% of payouts settle in under 1 s
//   H2  A sharer is never stiffed        ≤ 1 MiB relayed but unpaid when any session ends
//   H3  Onboarding needs no operator     every new sharer that stays 10+ min gets a working channel by itself
//   H4  Sharers come back                ≥ 50% of sharers who joined 7+ days ago still share on day 7
//
// A hypothesis without enough data yet says "pending" and what it is waiting for.
import { MIB, type PaymentTerms } from "@perbyte/protocol";
import type { Repo } from "./repo.ts";
import type { TunnelServer } from "./tunnel/server.ts";
import { RELIABILITY_WINDOW_MS, type Reliability } from "./reliability.ts";

export type HypothesisStatus = "pass" | "fail" | "pending";

export interface Hypothesis {
  id: "H1" | "H2" | "H3" | "H4";
  title: string;
  passIf: string;
  status: HypothesisStatus;
  /** The headline number, formatted. */
  value: string;
  detail: string;
  sample: number;
}

const DAY = 86_400_000;
const H1_MIN_SAMPLE = 50;

function percentile(sorted: number[], p: number): number | null {
  if (!sorted.length) return null;
  return sorted[Math.min(sorted.length - 1, Math.max(0, Math.ceil((p / 100) * sorted.length) - 1))]!;
}

const plural = (n: number, one: string, many = `${one}s`) => `${n} ${n === 1 ? one : many}`;
const pct = (x: number) => `${(Math.floor(x * 1000) / 10).toFixed(1)}%`;
const day = (ms: number) => new Date(ms).toISOString().slice(0, 10);

export function pilotReport(repo: Repo, tunnels: TunnelServer, reliability: Reliability, terms: PaymentTerms, now = Date.now()) {
  const weekAgo = now - RELIABILITY_WINDOW_MS;
  const hypotheses: Hypothesis[] = [];

  // H1: payment latency.
  const lat = repo.payoutLatencies(weekAgo).sort((a, b) => a - b);
  const under = lat.filter((l) => l < 1000).length;
  const p50 = percentile(lat, 50), p95 = percentile(lat, 95), p99 = percentile(lat, 99);
  hypotheses.push({
    id: "H1", title: "Per-MiB payments are fast", passIf: "≥ 99% of payouts settle in under 1 s",
    status: lat.length < H1_MIN_SAMPLE ? "pending" : under / lat.length >= 0.99 ? "pass" : "fail",
    value: lat.length ? `${pct(under / lat.length)} under 1 s` : "no payouts yet",
    detail: lat.length
      ? `${plural(lat.length, "payout")} in 7 days · p50 ${p50} ms · p95 ${p95} ms · p99 ${p99} ms${lat.length < H1_MIN_SAMPLE ? ` · needs ${H1_MIN_SAMPLE} to judge` : ""}`
      : "waiting for the first payouts",
    sample: lat.length,
  });

  // H2: unpaid bytes when a session ends (the sharer's exposure at cut-off).
  const ended = repo.endedSessions(weekAgo).filter((s) => s.bytes > 0);
  const unpaid = ended.map((s) => ({ ...s, unpaid: Math.max(0, s.bytes - s.ticks * terms.tickBytes) }));
  const worst = unpaid.reduce((m, s) => Math.max(m, s.unpaid), 0);
  const over = unpaid.filter((s) => s.unpaid > terms.tickBytes).length;
  hypotheses.push({
    id: "H2", title: "A sharer is never stiffed", passIf: `≤ ${terms.tickBytes / MIB} MiB relayed but unpaid when a session ends`,
    status: ended.length === 0 ? "pending" : over === 0 ? "pass" : "fail",
    value: ended.length ? `worst ${(worst / MIB).toFixed(2)} MiB unpaid` : "no relaying sessions yet",
    detail: ended.length
      ? `${plural(ended.length, "session")} that relayed traffic ended in 7 days; ${over} left more than ${terms.tickBytes / MIB} MiB unpaid`
      : "waiting for a session that relays traffic to end",
    sample: ended.length,
  });

  // H3: onboarding without an operator.
  const journeys = repo.sharerJourneys(now);
  const stayed = journeys.filter((j) => j.longestMs >= 10 * 60_000);
  const ready = (j: (typeof journeys)[number]) => j.firstPaid !== null || j.channel === "ready";
  const stuck = stayed.filter((j) => !ready(j));
  const toFirstPay = journeys.filter((j) => j.firstPaid !== null).map((j) => j.firstPaid! - j.joined).sort((a, b) => a - b);
  const medianFirstPay = percentile(toFirstPay, 50);
  hypotheses.push({
    id: "H3", title: "Onboarding needs no operator", passIf: "0 manual channel actions; every sharer that stays 10+ min gets paid",
    status: stayed.length === 0 ? "pending" : stuck.length === 0 ? "pass" : "fail",
    value: `${stayed.length - stuck.length} of ${stayed.length} ready by themselves`,
    detail: `${plural(journeys.length, "sharer")} joined · ${journeys.reduce((a, j) => a + j.sponsored, 0)} deposits sponsored automatically · ` +
      `0 manual channel actions (the gateway has no manual path)` +
      (medianFirstPay !== null ? ` · median ${Math.round(medianFirstPay / 1000)} s from joining to first payment` : ""),
    sample: stayed.length,
  });

  // H4: day-7 retention.
  const cohort = journeys.filter((j) => j.joined <= now - 7 * DAY);
  const retained = cohort.filter((j) => j.lastSession !== null && j.lastSession >= j.joined + 6 * DAY);
  const cohort1 = journeys.filter((j) => j.joined <= now - DAY);
  const back1 = cohort1.filter((j) => j.daysActive >= 2);
  const firstEligible = journeys.length ? Math.min(...journeys.map((j) => j.joined)) + 7 * DAY : null;
  hypotheses.push({
    id: "H4", title: "Sharers come back", passIf: "≥ 50% of sharers still share on day 7",
    status: cohort.length === 0 ? "pending" : retained.length / cohort.length >= 0.5 ? "pass" : "fail",
    value: cohort.length ? `${retained.length} of ${cohort.length} on day 7` : "cohort not 7 days old yet",
    detail: (cohort.length ? "" : firstEligible ? `first sharers reach day 7 on ${day(firstEligible)} · ` : "") +
      `early signal: ${back1.length} of ${cohort1.length} sharers older than a day came back on another day`,
    sample: cohort.length,
  });

  // Network now and this week.
  const cohortOf = new Map(journeys.map((j) => [j.pubkey, j.cohort]));
  const online = tunnels.list().filter((s) => cohortOf.has(s.pubkey));
  const onlineByCountry: Record<string, number> = {};
  for (const s of online) onlineByCountry[s.country] = (onlineByCountry[s.country] ?? 0) + 1;
  const footprint = repo.sessionFootprint();
  // Networks seen: ended sessions (recorded at the end) plus the exits of sharers online now.
  const nets = new Map<string, Set<string>>();
  const addNet = (country: string, org: string | null | undefined) => { if (org) (nets.get(country) ?? nets.set(country, new Set()).get(country)!).add(org); };
  for (const x of footprint.networks) addNet(x.country, x.network);
  for (const s of online) addNet(s.country, s.exit?.org);
  const countries = [...footprint.countries];
  for (const c of Object.keys(onlineByCountry)) if (!countries.some((x) => x.country === c)) countries.push({ country: c, sharers: onlineByCountry[c]! });
  const hourly = repo.payoutsByHour(now - 48 * 3_600_000);
  const byHour = new Map(hourly.map((h) => [h.hour, h]));
  const firstHour = Math.floor((now - 47 * 3_600_000) / 3_600_000) * 3_600_000;
  const hours = Array.from({ length: 48 }, (_, i) => byHour.get(firstHour + i * 3_600_000) ?? { hour: firstHour + i * 3_600_000, paid: 0, failed: 0, amount: "0" });
  const lat24 = repo.payoutLatencies(now - DAY).sort((a, b) => a - b);
  const week = repo.payoutsByHour(weekAgo);
  const weekPaid = week.reduce((a, h) => a + h.paid, 0);
  const weekAmount = week.reduce((a, h) => a + BigInt(h.amount), 0n);
  const failover = repo.failoverStats(weekAgo);
  const short = (k: string) => k.slice(0, 8) + "…" + k.slice(-6);

  return {
    generatedAt: now,
    window: { from: weekAgo, to: now },
    hypotheses,
    network: {
      online: online.length,
      onlineByCountry,
      sharersEver: journeys.length,
      team: journeys.filter((j) => j.cohort === "team").length,
      countriesEver: countries.length,
      networksEver: [...nets.values()].reduce((a, s) => a + s.size, 0),
      countries: countries.map((c) => ({ ...c, networks: nets.get(c.country)?.size ?? 0, online: onlineByCountry[c.country] ?? 0 })),
      paymentsWeek: weekPaid,
      paidWeekShannons: weekAmount.toString(),
      mibWeek: weekPaid * (terms.tickBytes / MIB),
      p50Ms24h: percentile(lat24, 50),
      manualChannelActions: 0,
      failover,
    },
    hourly: hours,
    leaderboard: reliability.table().slice(0, 15).map((r) => {
      const live = online.find((s) => s.pubkey === r.pubkey);
      // An online sharer is shown where it is routed now (its verified exit), like the countries table.
      return { ...r, country: live?.country ?? r.country, pubkey: short(r.pubkey), online: !!live };
    }),
    feedback: { ...repo.feedbackSummary(), quotes: repo.feedback({ publicOnly: true, limit: 12 }).map(({ role, rating, text, country, createdAt }) => ({ role, rating, text, country, createdAt })) },
  };
}

export type PilotReport = ReturnType<typeof pilotReport>;
