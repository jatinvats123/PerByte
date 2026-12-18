// Writes the pilot report (Markdown) from a gateway's live pilot API: the four hypotheses with
// their verdicts, the network, reliability, failover and the published feedback.
//
//   npm run pilot:report -- --gateway https://<domain> [--out docs/pilot-report.md]
//
// Without --gateway it reads PERBYTE_VERIFY_URL, then the domain in data/deploy.json.
// Network (ISP) names are not written: only how many there are.
import fs from "node:fs";
import path from "node:path";

interface Pilot {
  generatedAt: number;
  window: { from: number; to: number };
  hypotheses: { id: string; title: string; passIf: string; status: string; value: string; detail: string; sample: number }[];
  network: {
    online: number; sharersEver: number; team: number; countriesEver: number; networksEver: number;
    countries: { country: string; sharers: number; networks: number; online: number }[];
    paymentsWeek: number; paidWeekShannons: string; mibWeek: number; p50Ms24h: number | null; manualChannelActions: number;
    failover: { fetches: number; failovers: number; recovered: number };
  };
  hourly: { hour: number; paid: number }[];
  leaderboard: { pubkey: string; country: string; client: string | null; cohort: string; score: number; onlineHours: number; streams: number; streamsFailed: number; paid: number; payFailed: number; drops: number }[];
  feedback: { count: number; avgRating: number | null; quotes: { role: string; rating: number; text: string; country: string | null }[] };
}

function arg(name: string): string | undefined {
  const i = process.argv.indexOf(`--${name}`);
  return i > 0 ? process.argv[i + 1] : undefined;
}

function gatewayUrl(): string {
  const g = arg("gateway") ?? process.env.PERBYTE_VERIFY_URL;
  if (g) return g.replace(/\/$/, "");
  const deploy = path.resolve("data/deploy.json");
  if (fs.existsSync(deploy)) {
    const d = JSON.parse(fs.readFileSync(deploy, "utf8")) as { domain?: string };
    if (d.domain) return `https://${d.domain}`;
  }
  throw new Error("pass --gateway https://<domain>");
}

const ckb = (s: string) => (Number(BigInt(s)) / 1e8).toFixed(2);
const date = (ms: number) => new Date(ms).toISOString().replace("T", " ").slice(0, 16) + " UTC";
const mark = (s: string) => (s === "pass" ? "✅ pass" : s === "fail" ? "❌ fail" : "⏳ pending");

export function renderReport(p: Pilot, url: string): string {
  const n = p.network;
  const lines: string[] = [];
  lines.push(`# PerByte pilot report`, ``);
  lines.push(`Generated ${date(p.generatedAt)} from \`${url}/api/network/pilot\`. Window: ${date(p.window.from)} to ${date(p.window.to)}.`);
  lines.push(`Automated test runs are excluded. Numbers are small and reported as they are.`, ``);
  lines.push(`## Hypotheses (set before the pilot)`, ``);
  lines.push(`| # | Hypothesis | Pass if | Result | Verdict |`, `|---|---|---|---|---|`);
  for (const h of p.hypotheses) lines.push(`| ${h.id} | ${h.title} | ${h.passIf} | ${h.value} | ${mark(h.status)} |`);
  lines.push(``);
  for (const h of p.hypotheses) lines.push(`- **${h.id}:** ${h.detail}.`);
  lines.push(``, `## Network`, ``);
  lines.push(`- **Sharers:** ${n.sharersEver} so far${n.team ? ` (${n.team} run by the team)` : ""}, ${n.online} online when this was generated.`);
  lines.push(`- **Where:** ${n.countriesEver} ${n.countriesEver === 1 ? "country" : "countries"}, ${n.networksEver} distinct exit networks.`);
  lines.push(`- **Payments, last 7 days:** ${n.paymentsWeek.toLocaleString("en")} Fiber payments, ${ckb(n.paidWeekShannons)} CKB for ${n.mibWeek.toLocaleString("en")} MiB relayed. Median settle time in the last 24 h: ${n.p50Ms24h ?? "–"} ms.`);
  lines.push(`- **Operator work:** ${n.manualChannelActions} manual channel actions. Deposits and hub channels are opened by the gateway itself.`);
  lines.push(`- **Failover:** ${n.failover.failovers} of ${n.failover.fetches} LocalView downloads lost their sharer midway; ${n.failover.recovered} were finished by another sharer with a Range request.`);
  lines.push(``, `| Country | Sharers | Networks | Online |`, `|---|---|---|---|`);
  for (const c of n.countries) lines.push(`| ${c.country} | ${c.sharers} | ${c.networks} | ${c.online} |`);
  const busiest = [...p.hourly].sort((a, b) => b.paid - a.paid)[0];
  if (busiest?.paid) lines.push(``, `Busiest hour in the last 48 h: ${busiest.paid} payments (${date(busiest.hour)}).`);
  lines.push(``, `## Reliability (7 days)`, ``);
  lines.push(`Score = 100 × (0.45 × streams finished + 0.35 × payouts settled + 0.20 × stability), with a 9-in-10 prior. Buyers are routed to higher scores first.`, ``);
  lines.push(`| Sharer | Country | Client | Score | Online | Streams ok | Paid | Drops |`, `|---|---|---|---|---|---|---|---|`);
  for (const s of p.leaderboard) {
    lines.push(`| \`${s.pubkey}\`${s.cohort === "team" ? " (team)" : ""} | ${s.country} | ${s.client ?? "–"} | ${s.score} | ${s.onlineHours} h | ${s.streams - s.streamsFailed}/${s.streams} | ${s.paid}/${s.paid + s.payFailed} | ${s.drops} |`);
  }
  lines.push(``, `## Feedback`, ``);
  lines.push(p.feedback.count ? `${p.feedback.count} notes, average ${p.feedback.avgRating} / 5. Quoted only with the author's permission.` : `No feedback yet.`);
  for (const q of p.feedback.quotes) lines.push(``, `> ${q.text.replace(/\n+/g, " ")}`, `>`, `> ${q.role}${q.country ? `, ${q.country}` : ""} · ${q.rating}/5`);
  lines.push(``, `## Raw data`, ``);
  for (const f of ["payouts", "sessions", "localview"]) lines.push(`- [${f}.csv](${url}/api/network/export/${f}.csv?days=30)`);
  lines.push(`- Every payment's preimage and the daily Merkle roots on CKB: ${url}/live (\`npm run verify -- --gateway ${url}\`).`, ``);
  return lines.join("\n");
}

if (import.meta.url === `file:///${process.argv[1]?.replace(/\\/g, "/").replace(/^\//, "")}` || process.argv[1]?.endsWith("pilot-report.ts")) {
  const url = gatewayUrl();
  const res = await fetch(`${url}/api/network/pilot`);
  if (!res.ok) throw new Error(`${url}/api/network/pilot: HTTP ${res.status}`);
  const md = renderReport((await res.json()) as Pilot, url);
  const out = arg("out");
  if (out) { fs.writeFileSync(out, md); console.log(`wrote ${out}`); } else process.stdout.write(md);
}
