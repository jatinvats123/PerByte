import { useEffect, useMemo, useState } from "react";
import { CheckCircle, Clock, DownloadSimple, PuzzlePiece, Table, ChartBar, XCircle, ChatCircleText, Star } from "@phosphor-icons/react";
import { Link } from "react-router";
import { Page } from "../components/Layout.tsx";
import { Badge, Button, Empty, Field, Input, Panel, PanelHeader, Select, Skeleton, Stat, Textarea, cx } from "../components/ui.tsx";
import { EXTENSION_ZIP, exportUrl, gateway, type FeedbackInput, type HypothesisStatus, type PilotReport } from "../lib/api.ts";
import { useAsync, useNow } from "../lib/hooks.ts";
import { ago, ckb, countryName } from "../lib/format.ts";

const STATUS: Record<HypothesisStatus, { tone: "accent" | "danger" | "neutral"; label: string; icon: React.ReactNode }> = {
  pass: { tone: "accent", label: "Pass", icon: <CheckCircle size={14} weight="fill" /> },
  fail: { tone: "danger", label: "Fail", icon: <XCircle size={14} weight="fill" /> },
  pending: { tone: "neutral", label: "Pending", icon: <Clock size={14} weight="bold" /> },
};

const plural = (n: number, one: string, many = `${one}s`) => `${n} ${n === 1 ? one : many}`;
const hourLabel = (ms: number) => new Date(ms).toLocaleString(undefined, { weekday: "short", hour: "2-digit", minute: "2-digit" });

/** Fiber payments per hour, last 48 h: one series, so no legend; hover a bar for its numbers; a table view for screen readers and exact values. */
function PaymentsPerHour({ hours }: { hours: PilotReport["hourly"] }) {
  const [hover, setHover] = useState<number | null>(null);
  const [asTable, setAsTable] = useState(false);
  const max = Math.max(1, ...hours.map((h) => h.paid));
  const total = hours.reduce((a, h) => a + h.paid, 0);
  const h = hover === null ? null : hours[hover]!;
  return (
    <Panel>
      <PanelHeader
        title="Fiber payments per hour"
        description={`Last 48 hours · ${total.toLocaleString()} payments, one per MiB relayed`}
        action={
          <Button variant="ghost" onClick={() => setAsTable((v) => !v)} aria-pressed={asTable}>
            {asTable ? <ChartBar size={16} /> : <Table size={16} />} {asTable ? "Chart" : "Table"}
          </Button>
        }
      />
      {asTable ? (
        <div className="max-h-80 overflow-auto">
          <table className="w-full text-sm">
            <thead className="sticky top-0 bg-surface text-left text-ink-3"><tr><th className="px-5 py-2 font-normal">Hour</th><th className="px-5 py-2 text-right font-normal">Paid</th><th className="px-5 py-2 text-right font-normal">Failed</th><th className="px-5 py-2 text-right font-normal">CKB</th></tr></thead>
            <tbody className="tabular font-mono">
              {[...hours].reverse().map((x) => (
                <tr key={x.hour} className="border-t border-line"><td className="px-5 py-1.5 font-sans">{hourLabel(x.hour)}</td><td className="px-5 py-1.5 text-right">{x.paid}</td><td className="px-5 py-1.5 text-right">{x.failed}</td><td className="px-5 py-1.5 text-right">{ckb(x.amount)}</td></tr>
              ))}
            </tbody>
          </table>
        </div>
      ) : (
        <div className="px-5 pb-4 pt-5">
          <div className="relative">
            {/* recessive gridline at the max, labelled once */}
            <div className="pointer-events-none absolute inset-x-0 top-0 border-t border-dashed border-line" />
            <span className="tabular pointer-events-none absolute -top-2.5 left-0 bg-surface pr-1 font-mono text-xs text-ink-3">{max}</span>
            <div className="flex h-40 items-end gap-[2px]" onMouseLeave={() => setHover(null)} role="img" aria-label={`Payments per hour over the last 48 hours, ${total} in all, at most ${max} in one hour`}>
              {hours.map((x, i) => (
                <div key={x.hour} className="flex h-full flex-1 items-end" onMouseEnter={() => setHover(i)}>
                  <div
                    className={cx("w-full rounded-t-[4px] transition-colors", x.paid ? (hover === i ? "bg-accent-hover" : "bg-accent") : "bg-line")}
                    style={{ height: x.paid ? `${Math.max(3, (x.paid / max) * 100)}%` : "2px" }}
                  />
                </div>
              ))}
            </div>
            {h && hover !== null && (
              <div
                className={cx("pointer-events-none absolute bottom-full z-10 mb-2 whitespace-nowrap rounded-[var(--radius-control)] border border-line bg-surface px-3 py-2 text-xs shadow-[var(--shadow-panel)]",
                  hover < hours.length * 0.15 ? "" : hover > hours.length * 0.85 ? "-translate-x-full" : "-translate-x-1/2")}
                style={{ left: `${((hover + (hover < hours.length * 0.15 ? 0 : hover > hours.length * 0.85 ? 1 : 0.5)) / hours.length) * 100}%` }}
              >
                <div className="text-ink-3">{hourLabel(h.hour)}</div>
                <div className="tabular font-mono text-ink">{h.paid} paid{h.failed ? ` · ${h.failed} failed` : ""} · {ckb(h.amount)} CKB</div>
              </div>
            )}
          </div>
          <div className="mt-2 flex justify-between text-xs text-ink-3">
            <span>{hours[0] ? hourLabel(hours[0].hour) : ""}</span>
            <span>now</span>
          </div>
        </div>
      )}
    </Panel>
  );
}

function FeedbackForm() {
  const [f, setF] = useState<FeedbackInput>({ role: "sharer", rating: 5, text: "", quoteOk: true });
  const [state, setState] = useState<{ s: "idle" | "sending" | "sent" } | { s: "error"; message: string }>({ s: "idle" });
  useEffect(() => {
    const role = new URLSearchParams(window.location.search).get("role");
    if (role === "sharer" || role === "buyer" || role === "visitor") setF((x) => ({ ...x, role }));
  }, []);
  if (state.s === "sent") return <p className="p-5 text-sm text-ink-2">Thank you. We read every note; with your permission, it may appear here once reviewed.</p>;
  return (
    <form
      className="flex flex-col gap-4 p-5"
      onSubmit={async (e) => {
        e.preventDefault();
        setState({ s: "sending" });
        try { await gateway.feedback({ ...f, country: f.country || undefined }); setState({ s: "sent" }); }
        catch (err) { setState({ s: "error", message: (err as Error).message }); }
      }}
    >
      <div className="grid gap-4 sm:grid-cols-3">
        <Field label="I am a" htmlFor="fb-role">
          <Select id="fb-role" value={f.role} onChange={(e) => setF({ ...f, role: e.target.value as FeedbackInput["role"] })}>
            <option value="sharer">Sharer</option><option value="buyer">Buyer</option><option value="visitor">Visitor</option>
          </Select>
        </Field>
        <Field label="Rating" htmlFor="fb-rating">
          <Select id="fb-rating" value={f.rating} onChange={(e) => setF({ ...f, rating: Number(e.target.value) })}>
            {[5, 4, 3, 2, 1].map((n) => <option key={n} value={n}>{n} / 5</option>)}
          </Select>
        </Field>
        <Field label="Country (optional)" htmlFor="fb-country">
          <Input id="fb-country" maxLength={2} placeholder="IN" value={f.country ?? ""} onChange={(e) => setF({ ...f, country: e.target.value.toUpperCase() })} />
        </Field>
      </div>
      <Field label="How did it go?" htmlFor="fb-text" hint="What worked, what broke, would you keep sharing? No personal details, please.">
        <Textarea id="fb-text" rows={3} maxLength={800} required minLength={3} value={f.text} onChange={(e) => setF({ ...f, text: e.target.value })} />
      </Field>
      <label className="flex items-center gap-2 text-sm text-ink-2">
        <input type="checkbox" checked={f.quoteOk} onChange={(e) => setF({ ...f, quoteOk: e.target.checked })} className="size-4 accent-[var(--color-accent)]" />
        You may quote this publicly (without my name)
      </label>
      <div className="flex items-center gap-3">
        <Button type="submit" busy={state.s === "sending"} disabled={state.s === "sending" || f.text.trim().length < 3}>Send feedback</Button>
        {state.s === "error" && <span className="text-sm text-danger">{state.message}</span>}
      </div>
    </form>
  );
}

export function Network() {
  const pilot = useAsync(() => gateway.pilot(), [], 15_000);
  const net = useAsync(() => gateway.network(), [], 15_000);
  const now = useNow(30_000);
  const d = pilot.data;
  useEffect(() => { document.title = "Network | PerByte Share"; }, []);
  const passed = useMemo(() => d?.hypotheses.filter((h) => h.status === "pass").length ?? 0, [d]);

  return (
    <Page
      title="The pilot, live"
      description={<>Real home connections sharing bandwidth for Fiber micropayments. Four hypotheses were set before the pilot started; each one is judged here from the gateway's own records, every 15 seconds. Automated test runs are left out.</>}
    >
      <div className="grid gap-px overflow-hidden rounded-[var(--radius-panel)] border border-line bg-line sm:grid-cols-2 lg:grid-cols-5">
        <Stat
          label="Sharers online"
          value={d ? String(d.network.online) : "…"}
          sub={d ? (d.network.online > 0
            ? `${plural(Object.keys(d.network.onlineByCountry).length, "country", "countries")} right now`
            : net.data?.lastSeenAt ? `Last sharer seen ${ago(net.data.lastSeenAt, now)}` : "No one is sharing at this moment") : undefined}
          className="bg-surface p-5"
        />
        <Stat label="Sharers so far" value={d ? String(d.network.sharersEver) : "…"} sub={d ? `${plural(d.network.countriesEver, "country", "countries")} · ${plural(d.network.networksEver, "network")}${d.network.team ? ` · ${d.network.team} ours` : ""}` : undefined} className="bg-surface p-5" />
        <Stat label="Fiber payments, 7 days" value={d ? d.network.paymentsWeek.toLocaleString() : "…"} sub={d ? `${ckb(d.network.paidWeekShannons)} CKB for ${d.network.mibWeek.toLocaleString()} MiB` : undefined} className="bg-surface p-5" />
        <Stat label="Median payment" value={d ? (d.network.p50Ms24h === null ? "–" : `${d.network.p50Ms24h} ms`) : "…"} sub="settle time, last 24 h" className="bg-surface p-5" />
        <Stat label="Manual channel actions" value={d ? String(d.network.manualChannelActions) : "…"} sub={d ? (d.network.failover.failovers ? `failover finished ${d.network.failover.recovered} of ${d.network.failover.failovers} dropped downloads` : "no dropped downloads yet") : undefined} className="bg-surface p-5" />
      </div>

      <Panel className="mt-6">
        <PanelHeader title="Hypotheses" description={d ? `${passed} of ${d.hypotheses.length} passing · judged over the last 7 days` : "Set before the pilot started"} />
        {!d ? <div className="p-5"><Skeleton className="h-24 w-full" /></div> : (
          <ul className="divide-y divide-line">
            {d.hypotheses.map((h) => (
              <li key={h.id} className="grid gap-2 px-5 py-4 sm:grid-cols-[3rem_minmax(0,1fr)_minmax(0,14rem)_6rem] sm:items-center">
                <span className="font-mono text-sm text-ink-3">{h.id}</span>
                <div className="min-w-0">
                  <p className="font-medium text-ink">{h.title}</p>
                  <p className="text-sm text-ink-3">Pass if {h.passIf.charAt(0).toLowerCase() + h.passIf.slice(1)}. {h.detail.charAt(0).toUpperCase() + h.detail.slice(1)}.</p>
                </div>
                <span className="tabular font-mono text-sm text-ink">{h.value}</span>
                <span className="sm:justify-self-end"><Badge tone={STATUS[h.status].tone}><span className="inline-flex items-center gap-1">{STATUS[h.status].icon}{STATUS[h.status].label}</span></Badge></span>
              </li>
            ))}
          </ul>
        )}
      </Panel>

      <div className="mt-6">{d ? <PaymentsPerHour hours={d.hourly} /> : <Skeleton className="h-60 w-full" />}</div>

      <div className="mt-6 grid gap-6 lg:grid-cols-[minmax(0,2fr)_minmax(0,3fr)]">
        <Panel>
          <PanelHeader title="Countries" description="Every country a sharer has shared from" />
          {!d ? <div className="p-5"><Skeleton className="h-24 w-full" /></div> : d.network.countries.length === 0 ? (
            <Empty icon={<PuzzlePiece size={20} />} title="No sharers yet">Be the first: install the extension below.</Empty>
          ) : (
            <table className="w-full text-sm">
              <thead className="text-left text-ink-3"><tr><th className="px-5 py-2 font-normal">Country</th><th className="px-3 py-2 text-right font-normal">Online</th><th className="px-3 py-2 text-right font-normal">Sharers</th><th className="px-5 py-2 text-right font-normal">Networks</th></tr></thead>
              <tbody className="tabular font-mono">
                {d.network.countries.map((c) => (
                  <tr key={c.country} className="border-t border-line">
                    <td className="px-5 py-2 font-sans">{countryName(c.country)}</td>
                    <td className="px-3 py-2 text-right">{c.online ? <span className="text-accent">{c.online}</span> : 0}</td>
                    <td className="px-3 py-2 text-right">{c.sharers}</td>
                    <td className="px-5 py-2 text-right">{c.networks}</td>
                  </tr>
                ))}
              </tbody>
            </table>
          )}
        </Panel>

        <Panel>
          <PanelHeader title="Reliability" description="Score 0–100 over 7 days: streams finished, payouts settled, connection drops. Buyers are routed to higher scores first." />
          {!d ? <div className="p-5"><Skeleton className="h-24 w-full" /></div> : d.leaderboard.length === 0 ? (
            <p className="p-5 text-sm text-ink-3">No sharer has been online in the last 7 days.</p>
          ) : (
            <div className="overflow-x-auto">
              <table className="w-full text-sm">
                <thead className="text-left text-ink-3"><tr>
                  <th className="px-5 py-2 font-normal">Sharer</th><th className="px-3 py-2 text-right font-normal">Score</th><th className="px-3 py-2 text-right font-normal">Online</th>
                  <th className="px-3 py-2 text-right font-normal">Streams ok</th><th className="px-3 py-2 text-right font-normal">Paid</th><th className="px-5 py-2 text-right font-normal">Drops</th>
                </tr></thead>
                <tbody className="tabular font-mono">
                  {d.leaderboard.map((s) => (
                    <tr key={s.pubkey} className="border-t border-line">
                      <td className="px-5 py-2">
                        <span className="flex items-center gap-2 whitespace-nowrap">
                          <span className={cx("size-2 rounded-full", s.online ? "bg-accent" : "bg-line-strong")} aria-label={s.online ? "online" : "offline"} />
                          <span className="font-sans text-ink">{countryName(s.country)}</span>
                          <span className="text-xs text-ink-3">{s.pubkey}</span>
                          {s.client && <Badge>{s.client}</Badge>}
                          {s.cohort === "team" && <Badge>team</Badge>}
                        </span>
                      </td>
                      <td className="px-3 py-2 text-right text-ink">{s.score}</td>
                      <td className="px-3 py-2 text-right">{s.onlineHours} h</td>
                      <td className="px-3 py-2 text-right">{s.streams ? `${s.streams - s.streamsFailed}/${s.streams}` : "–"}</td>
                      <td className="px-3 py-2 text-right">{s.paid + s.payFailed ? `${s.paid}/${s.paid + s.payFailed}` : "–"}</td>
                      <td className="px-5 py-2 text-right">{s.drops}</td>
                    </tr>
                  ))}
                </tbody>
              </table>
            </div>
          )}
        </Panel>
      </div>

      <div className="mt-6 grid gap-6 lg:grid-cols-2">
        <Panel>
          <div id="feedback" />
          <PanelHeader title="What people say" description={d?.feedback.count ? `${plural(d.feedback.count, "note")} · average ${d.feedback.avgRating} / 5 · quoted only with permission, after review` : "Quoted only with permission, after review"} />
          {d && d.feedback.quotes.length > 0 && (
            <ul className="divide-y divide-line border-b border-line">
              {d.feedback.quotes.map((q, i) => (
                <li key={i} className="px-5 py-4 text-sm">
                  <p className="text-ink">“{q.text}”</p>
                  <p className="mt-1 flex items-center gap-1 text-ink-3">
                    {q.role}{q.country ? `, ${countryName(q.country)}` : ""} · <Star size={12} weight="fill" aria-hidden /> {q.rating}/5
                  </p>
                </li>
              ))}
            </ul>
          )}
          {d && d.feedback.quotes.length === 0 && (
            <div className="flex items-center gap-2 border-b border-line px-5 py-4 text-sm text-ink-3"><ChatCircleText size={16} /> No published quotes yet.</div>
          )}
          <FeedbackForm />
        </Panel>

        <div className="flex flex-col gap-6">
          <Panel>
            <PanelHeader title="Join the pilot" description="Share from Chrome in two minutes. No CKB needed: the deposit is sponsored." />
            <ol className="flex flex-col gap-3 p-5 text-sm text-ink-2">
              <li>1. <a href={EXTENSION_ZIP} className="font-medium text-accent underline-offset-4 hover:underline" download>Download the sharer extension</a> and unzip it.</li>
              <li>2. Open <code className="rounded bg-surface-2 px-1 font-mono text-xs">chrome://extensions</code>, turn on Developer mode, choose <span className="text-ink">Load unpacked</span> and pick the folder.</li>
              <li>3. Click the PerByte icon and switch sharing on. Your Fiber node starts inside the browser and earns per MiB.</li>
            </ol>
            <div className="flex flex-wrap gap-3 border-t border-line px-5 py-4">
              <a href={EXTENSION_ZIP} download className="inline-flex h-10 items-center gap-2 rounded-[var(--radius-control)] bg-accent px-4 text-sm font-medium text-accent-ink hover:bg-accent-hover">
                <DownloadSimple size={16} weight="bold" /> Sharer extension (.zip)
              </a>
              <Link to="/share" className="inline-flex h-10 items-center rounded-[var(--radius-control)] border border-line-strong px-4 text-sm font-medium text-ink hover:border-ink-3">Desktop agent instead</Link>
            </div>
          </Panel>

          <Panel>
            <PanelHeader title="Raw data" description="The pilot's records as CSV, last 7 days. No buyer identities, IP addresses or visited URLs." />
            <ul className="flex flex-col divide-y divide-line text-sm">
              {([
                ["payouts", "Every Fiber payment to a sharer: amount, fee, settle time"],
                ["sessions", "Every sharer connection: country, client, bytes, ticks paid, why it ended"],
                ["localview", "Every LocalView fetch: country, bytes, time, sharers used"],
              ] as const).map(([file, what]) => (
                <li key={file} className="flex items-center justify-between gap-4 px-5 py-3">
                  <span><span className="font-mono text-ink">{file}.csv</span><span className="block text-ink-3">{what}</span></span>
                  <a href={exportUrl(file)} className="inline-flex shrink-0 items-center gap-1 text-accent underline-offset-4 hover:underline"><DownloadSimple size={14} /> CSV</a>
                </li>
              ))}
            </ul>
            <p className="border-t border-line px-5 py-3 text-sm text-ink-3">Payments are also provable one by one: see <Link to="/live" className="text-accent underline-offset-4 hover:underline">Receipts</Link>.</p>
          </Panel>
        </div>
      </div>
    </Page>
  );
}
