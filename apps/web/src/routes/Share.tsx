import { useEffect, useState } from "react";
import { motion, useReducedMotion } from "motion/react";
import { ArrowsClockwise, Coins, Globe, PlugsConnected, Wallet } from "@phosphor-icons/react";
import { ApiError, EXTENSION_ZIP, agent, gateway, type AgentStatus, type SharingSettings } from "../lib/api.ts";
import { useAsync, useEventStream, useNow } from "../lib/hooks.ts";
import { ago, bytes, ckb, clock, countryName, CATEGORY_LABELS, duration, shortKey } from "../lib/format.ts";
import { Page } from "../components/Layout.tsx";
import { Badge, Button, Empty, Field, Input, Notice, Panel, PanelHeader, Skeleton, Stat, Toggle, buttonClass, cx } from "../components/ui.tsx";

const PAUSE_TEXT: Record<string, string> = {
  user: "Sharing is off.",
  outside_hours: "Paused outside the hours you chose.",
  daily_cap: "Paused: today's limit is reached.",
  unpaid: "Paused until the last megabyte is paid.",
  shutdown: "The agent is shutting down.",
};

function headline(s: AgentStatus): { text: string; tone: "accent" | "warn" | "danger" | "neutral" } {
  if (s.gateway.state === "rejected") return { text: "The gateway refused this agent.", tone: "danger" };
  if (s.gateway.state !== "connected") return { text: "Connecting to the PerByte network.", tone: "warn" };
  if (!s.enabled) return { text: "Sharing is off.", tone: "neutral" };
  const reason = s.session?.pauseReason;
  if (reason) return { text: PAUSE_TEXT[reason] ?? `Paused (${reason}).`, tone: "warn" };
  if ((s.session?.activeStreams ?? 0) > 0) return { text: `Sharing now, ${s.session!.activeStreams} open connection${s.session!.activeStreams === 1 ? "" : "s"}.`, tone: "accent" };
  return { text: "Ready. Waiting for traffic.", tone: "accent" };
}

function AgentMissing({ onRetry }: { onRetry: () => void }) {
  // On a deployed network the gateway advertises its hub; locally the dev topology is used.
  const net = useAsync(() => gateway.network(), []);
  const hub = net.data?.hub ?? null;
  const steps = hub
    ? [
        { t: "Start your Fiber node (testnet)", c: "npm run nodes:start" },
        { t: "Start the agent, pointed at this network", c: `PERBYTE_GATEWAY_URL=${window.location.origin} \\\n  PERBYTE_HUB_ADDR=${hub} \\\n  npm run sharer` },
      ]
    : [
        { t: "Start your Fiber node", c: "npm run nodes:start" },
        { t: "Open a channel so you can receive", c: "npm run nodes:bootstrap" },
        { t: "Start the agent", c: "npm run sharer" },
      ];
  return (
    <Page title="Share your bandwidth" description="The sharer app runs on your own computer, next to your own Fiber node, so earnings go straight into your payment channel.">
      <Panel className="mb-6 flex flex-col gap-4 p-6 md:flex-row md:items-center md:justify-between">
        <div>
          <h2 className="text-lg font-semibold tracking-tight">Easiest: the Chrome extension</h2>
          <p className="mt-1 max-w-[60ch] text-sm leading-relaxed text-ink-2">
            A Fiber node runs inside the browser; no install, no CKB needed (the channel deposit is sponsored). Unzip it, open chrome://extensions, turn on Developer mode and choose Load unpacked.
          </p>
        </div>
        <a href={EXTENSION_ZIP} download className={buttonClass("primary", "h-11 shrink-0 px-5")}>
          Download the extension
        </a>
      </Panel>
      <Panel className="p-6 md:p-8">
        <div className="grid gap-8 lg:grid-cols-[1fr_1.2fr]">
          <div>
            <PlugsConnected size={32} className="text-accent" aria-hidden />
            <h2 className="mt-4 text-xl font-semibold tracking-tight">The agent is not running on this computer</h2>
            <p className="mt-2 max-w-[48ch] leading-relaxed text-ink-2">
              This page talks to the PerByte agent at 127.0.0.1:7777. Start it, then come back. It connects out to the network, so no router setup is needed.
            </p>
            <Button variant="secondary" className="mt-6" onClick={onRetry}><ArrowsClockwise size={16} /> Check again</Button>
          </div>
          <ol className="space-y-5">
            {steps.map((s) => (
              <li key={s.t}>
                <p className="font-medium">{s.t}</p>
                <pre className="mt-2 overflow-x-auto rounded-[var(--radius-control)] bg-surface-2 px-4 py-3 font-mono text-sm">{s.c}</pre>
              </li>
            ))}
          </ol>
        </div>
        {hub && (
          <p className="mt-6 border-t border-line pt-5 text-sm text-ink-3">
            Your node needs a payment channel from the hub before it can be paid. On this testnet network the operator opens it for you after your agent first connects.
          </p>
        )}
      </Panel>
    </Page>
  );
}

const HOURS = Array.from({ length: 24 }, (_, i) => i);

function SettingsForm({ settings, onSaved }: { settings: SharingSettings; onSaved: (s: AgentStatus) => void }) {
  const [capGiB, setCapGiB] = useState(String(+(settings.dailyCapBytes / 1024 ** 3).toFixed(2)));
  const [hours, setHours] = useState<number[]>(settings.allowedHours);
  const [blocked, setBlocked] = useState<string[]>(settings.blockedCategories);
  const [maxStreams, setMaxStreams] = useState(String(settings.maxStreams));
  const [busy, setBusy] = useState(false);
  const [msg, setMsg] = useState<{ tone: "accent" | "danger"; text: string } | null>(null);

  const dirty =
    Number(capGiB) * 1024 ** 3 !== settings.dailyCapBytes ||
    hours.join() !== settings.allowedHours.join() ||
    blocked.slice().sort().join() !== settings.blockedCategories.slice().sort().join() ||
    Number(maxStreams) !== settings.maxStreams;

  const save = async () => {
    const cap = Number(capGiB);
    const streams = Number(maxStreams);
    if (!Number.isFinite(cap) || cap < 0) return setMsg({ tone: "danger", text: "The daily limit must be 0 or more." });
    if (!Number.isInteger(streams) || streams < 1 || streams > 512) return setMsg({ tone: "danger", text: "Connections must be between 1 and 512." });
    setBusy(true);
    setMsg(null);
    try {
      const s = await agent.saveSettings({ dailyCapBytes: Math.round(cap * 1024 ** 3), allowedHours: [...hours].sort((a, b) => a - b), blockedCategories: blocked, maxStreams: streams });
      onSaved(s);
      setMsg({ tone: "accent", text: "Saved. The network sees the change immediately." });
    } catch (err) {
      setMsg({ tone: "danger", text: err instanceof ApiError ? err.message : "Could not save." });
    } finally {
      setBusy(false);
    }
  };

  const toggleHour = (h: number) => setHours((hs) => (hs.includes(h) ? hs.filter((x) => x !== h) : [...hs, h]));

  return (
    <div className="flex flex-col gap-6 p-5">
      <div className="grid gap-5 sm:grid-cols-2">
        <Field label="Daily limit (GiB)" htmlFor="cap" hint="0 means no limit.">
          <Input id="cap" inputMode="decimal" className="font-mono" value={capGiB} onChange={(e) => setCapGiB(e.target.value)} />
        </Field>
        <Field label="Max connections at once" htmlFor="streams">
          <Input id="streams" inputMode="numeric" className="font-mono" value={maxStreams} onChange={(e) => setMaxStreams(e.target.value)} />
        </Field>
      </div>

      <fieldset>
        <legend className="text-sm font-medium">Hours to share <span className="font-normal text-ink-3">({settings.timezone}; none selected means all day)</span></legend>
        <div className="mt-3 grid grid-cols-8 gap-1.5 sm:grid-cols-12">
          {HOURS.map((h) => (
            <button
              key={h}
              type="button"
              aria-pressed={hours.includes(h)}
              onClick={() => toggleHour(h)}
              className={cx(
                "tabular h-9 rounded-[var(--radius-control)] border font-mono text-xs transition-colors",
                hours.includes(h) ? "border-accent bg-accent-soft text-accent" : "border-line text-ink-3 hover:border-line-strong hover:text-ink",
              )}
            >
              {String(h).padStart(2, "0")}
            </button>
          ))}
        </div>
      </fieldset>

      <fieldset>
        <legend className="text-sm font-medium">Never use my connection for</legend>
        <div className="mt-3 grid gap-2 sm:grid-cols-2">
          {Object.entries(CATEGORY_LABELS).map(([k, label]) => (
            <label key={k} className="flex h-10 cursor-pointer items-center gap-3 rounded-[var(--radius-control)] border border-line px-3 text-sm hover:border-line-strong">
              <input
                type="checkbox"
                className="size-4 accent-[var(--accent)]"
                checked={blocked.includes(k)}
                onChange={(e) => setBlocked((b) => (e.target.checked ? [...b, k] : b.filter((x) => x !== k)))}
              />
              {label}
            </label>
          ))}
        </div>
      </fieldset>

      <div className="flex items-center justify-between gap-4">
        <p className={cx("text-sm", msg?.tone === "danger" ? "text-danger" : "text-accent")} role="status">{msg?.text}</p>
        <Button onClick={save} busy={busy} disabled={!dirty}>Save settings</Button>
      </div>
    </div>
  );
}

export function Share() {
  const first = useAsync(() => agent.status(), []);
  const live = useEventStream<AgentStatus>(first.data ? agent.eventsUrl : null, "status");
  const [override, setOverride] = useState<AgentStatus | null>(null);
  const status = override ?? live.data ?? first.data;
  useEffect(() => {
    setOverride(null);
  }, [live.data]);

  const activity = useAsync(() => agent.activity(50), [], 4000);
  const earnings = useAsync(() => agent.earnings(30), [], 4000);
  const wallet = useAsync(() => agent.wallet(), [], 10000);
  const [toggling, setToggling] = useState(false);
  const [toggleError, setToggleError] = useState<string | null>(null);
  const now = useNow(1000);
  const reduce = useReducedMotion();

  if (first.loading) {
    return <Page title="Your sharing"><div className="grid gap-6"><Skeleton className="h-32" /><Skeleton className="h-64" /></div></Page>;
  }
  if (!status) return <AgentMissing onRetry={first.reload} />;

  const h = headline(status);
  const s = status.session;
  const capPct = status.usage.cap > 0 ? Math.min(100, (status.usage.today / status.usage.cap) * 100) : 0;

  const setEnabled = async (v: boolean) => {
    setToggling(true);
    setToggleError(null);
    try {
      setOverride(await agent.setEnabled(v));
    } catch (err) {
      setToggleError(err instanceof ApiError ? err.message : "Could not reach the agent.");
    } finally {
      setToggling(false);
    }
  };

  return (
    <Page title="Your sharing" description={`${countryName(status.country)} | node ${shortKey(status.pubkey)}`}>
      <Panel className="mb-6 flex flex-col gap-6 p-6 md:flex-row md:items-center md:justify-between">
        <div className="flex items-center gap-4">
          <Toggle checked={status.enabled} onChange={setEnabled} disabled={toggling} label="Share my bandwidth" />
          <div>
            <p className="flex items-center gap-2 text-lg font-semibold tracking-tight">
              {h.tone === "accent" && status.enabled && (
                <motion.span
                  className="size-2 rounded-[1px] bg-accent-fill"
                  animate={reduce ? undefined : { opacity: [1, 0.3, 1] }}
                  transition={{ duration: 1.8, repeat: Infinity }}
                  aria-hidden
                />
              )}
              {h.text}
            </p>
            <p className="text-sm text-ink-3">
              {status.gateway.state === "connected" && s ? `Connected for ${duration(now - s.connectedAt)}` : status.gateway.error ?? status.gateway.state}
              {!live.connected && " | live updates reconnecting"}
            </p>
          </div>
        </div>
        {s && (
          <div className="text-sm text-ink-2 md:text-right">
            <p>Paid every <span className="font-mono">{bytes(s.terms.tickBytes, 0)}</span> at <span className="font-mono">{ckb(s.terms.pricePerTick)}</span> CKB</p>
            <p className="text-ink-3">Last payment took {s.lastPaymentMs != null ? `${s.lastPaymentMs} ms` : "-"}</p>
          </div>
        )}
      </Panel>

      {toggleError && (
        <div className="mb-6"><Notice tone="danger" title={status.enabled ? "Could not stop sharing" : "Could not start sharing"}>{toggleError}</Notice></div>
      )}

      {status.gateway.state === "rejected" && (
        <div className="mb-6"><Notice tone="danger" title="This agent's registration is no longer valid">{status.gateway.error} Restart the agent to register again.</Notice></div>
      )}

      <Panel className="mb-6 grid grid-cols-2 gap-6 p-6 md:grid-cols-4">
        <Stat label="Earned today" value={`${ckb(status.earnings.todayShannons)} CKB`} sub={`${status.earnings.todayTicks} megabytes paid`} />
        <Stat label="Earned in total" value={`${ckb(status.earnings.totalShannons)} CKB`} sub={`${status.earnings.totalTicks} megabytes paid`} />
        <div className="flex flex-col gap-1">
          <span className="text-sm text-ink-3">Shared today</span>
          <span className="tabular font-mono text-[26px] font-medium leading-tight tracking-tight">{bytes(status.usage.today)}</span>
          {status.usage.cap > 0 ? (
            <div className="mt-1 flex items-center gap-2 text-sm text-ink-3">
              <div className="h-1.5 flex-1 overflow-hidden bg-surface-2" role="progressbar" aria-valuenow={Math.round(capPct)} aria-valuemin={0} aria-valuemax={100} aria-label="Daily limit used">
                <div className="h-full bg-accent-fill transition-[width] duration-500" style={{ width: `${capPct}%` }} />
              </div>
              of {bytes(status.usage.cap, 0)}
            </div>
          ) : <span className="text-sm text-ink-3">No daily limit</span>}
        </div>
        <Stat label="This session" value={s ? `${s.ticksPaid} / ${s.ticksIssued}` : "-"} sub="invoices paid / issued" />
      </Panel>

      <div className="grid gap-6 lg:grid-cols-[1.5fr_1fr]">
        <Panel>
          <PanelHeader title="Sites served through you" description="Every destination, as your agent saw it. Content is encrypted; only names and sizes are visible." />
          {activity.loading ? <div className="space-y-2 p-5">{Array.from({ length: 5 }, (_, i) => <Skeleton key={i} className="h-9" />)}</div>
            : (activity.data ?? []).length === 0 ? <Empty icon={<Globe size={22} />} title="Nothing yet">When a business routes a request through you, it is listed here.</Empty>
            : (
              <div className="max-h-[28rem] overflow-auto">
                <table className="w-full text-sm">
                  <thead className="sticky top-0 bg-surface text-left text-ink-3">
                    <tr>
                      <th className="px-5 py-3 font-medium">Site</th>
                      <th className="px-5 py-3 font-medium">Purpose</th>
                      <th className="px-5 py-3 text-right font-medium">Size</th>
                      <th className="px-5 py-3 font-medium">When</th>
                    </tr>
                  </thead>
                  <tbody className="divide-y divide-line">
                    {activity.data!.map((a) => (
                      <tr key={a.id}>
                        <td className="px-5 py-3">
                          <span className="font-mono">{a.host}</span>
                          {a.outcome?.startsWith("refused") && <span className="ml-2"><Badge tone="danger">refused</Badge></span>}
                        </td>
                        <td className="px-5 py-3 text-ink-2">{CATEGORY_LABELS[a.category] ?? a.category}</td>
                        <td className="tabular whitespace-nowrap px-5 py-3 text-right font-mono">{bytes(a.bytes)}</td>
                        <td className="whitespace-nowrap px-5 py-3 text-ink-3">{a.closed_at ? clock(a.opened_at) : <Badge tone="accent">open</Badge>}</td>
                      </tr>
                    ))}
                  </tbody>
                </table>
              </div>
            )}
        </Panel>

        <div className="flex flex-col gap-6">
          <Panel>
            <PanelHeader title="Your Fiber channel" description="Where your earnings actually are." />
            {wallet.loading ? <div className="p-5"><Skeleton className="h-16" /></div>
              : wallet.error ? <div className="p-5"><Notice tone="warn" title="Cannot read your node">{wallet.error.message}</Notice></div>
              : wallet.data && wallet.data.channels.length === 0 ? <Empty icon={<Wallet size={22} />} title="No open channel">Open a channel with a hub so you can receive payments.</Empty>
              : wallet.data && (
                <div className="grid grid-cols-2 gap-6 p-5">
                  <Stat label="Yours, in channel" value={`${ckb(wallet.data.spendable)} CKB`} />
                  <Stat label="Can still receive" value={`${ckb(wallet.data.receivable, 0)} CKB`} />
                </div>
              )}
          </Panel>
          <Panel>
            <PanelHeader title="Payments" />
            {(earnings.data ?? []).length === 0 ? <Empty icon={<Coins size={22} />} title="No payments yet">Each shared megabyte is paid separately and shows up here.</Empty> : (
              <ul className="max-h-72 divide-y divide-line overflow-y-auto">
                {earnings.data!.map((e) => (
                  <li key={e.payment_hash} className="flex items-center justify-between px-5 py-2.5 text-sm">
                    <span className="text-ink-2">Megabyte {e.seq}</span>
                    <span className="flex items-center gap-3">
                      {e.status === "paid" ? <span className="text-ink-3">{ago(e.paid_at, now)}</span> : <Badge tone={e.status === "open" ? "neutral" : "warn"}>{e.status === "open" ? "invoiced" : "expired"}</Badge>}
                      <span className={cx("tabular font-mono", e.status === "paid" ? "text-accent" : "text-ink-3")}>+{ckb(e.amount)}</span>
                    </span>
                  </li>
                ))}
              </ul>
            )}
          </Panel>
        </div>
      </div>

      <Panel className="mt-6">
        <PanelHeader title="Sharing rules" description="Applied by your agent before any byte moves." />
        <SettingsForm key={JSON.stringify(status.settings)} settings={status.settings} onSaved={setOverride} />
      </Panel>
    </Page>
  );
}
