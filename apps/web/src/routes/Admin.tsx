import { useState, type FormEvent } from "react";
import { ArrowSquareOut, Tray, UsersThree } from "@phosphor-icons/react";
import { ApiError, gateway, type AdminBuyer, type AdminOverview } from "../lib/api.ts";
import { useAsync, useStoredState } from "../lib/hooks.ts";
import { ago, bytes, ckb, countryName, CATEGORY_LABELS, duration, shortKey } from "../lib/format.ts";
import { Page } from "../components/Layout.tsx";
import { Badge, Button, CopyField, Empty, Field, Input, Notice, Panel, PanelHeader, Skeleton, Stat, cx } from "../components/ui.tsx";

const TOKEN = "perbyte.adminToken";
type Filter = "pending" | "approved" | "rejected" | "suspended";

function BuyerReview({ b, token, onDone }: { b: AdminBuyer; token: string | null; onDone: (key: string | null) => void }) {
  const [note, setNote] = useState("");
  const [busy, setBusy] = useState<string | null>(null);
  const [error, setError] = useState<string | null>(null);
  const decide = async (status: "approved" | "rejected" | "suspended") => {
    setBusy(status);
    setError(null);
    try {
      const r = await gateway.admin.review(token, b.id, status, note || undefined);
      onDone(r.apiKey);
    } catch (err) {
      setError(err instanceof ApiError ? err.message : "Could not save the decision.");
    } finally {
      setBusy(null);
    }
  };
  return (
    <article className="grid gap-5 px-5 py-6 lg:grid-cols-[1.4fr_1fr]">
      <div>
        <div className="flex flex-wrap items-center gap-2">
          <h3 className="text-lg font-semibold tracking-tight">{b.company}</h3>
          <Badge>{CATEGORY_LABELS[b.category] ?? b.category}</Badge>
          <Badge tone={b.status === "approved" ? "accent" : b.status === "pending" ? "warn" : "danger"}>{b.status}</Badge>
        </div>
        <p className="mt-1 text-sm text-ink-3">
          <a href={b.website} target="_blank" rel="noreferrer noopener" className="inline-flex items-center gap-1 hover:text-ink">{b.website}<ArrowSquareOut size={13} /></a>
          {" "}| {b.contact_name}, {b.contact_email} | {countryName(b.country)} | applied {ago(b.created_at)}
        </p>
        <p className="mt-4 max-w-[70ch] whitespace-pre-wrap leading-relaxed text-ink-2">{b.use_case}</p>
        <div className="mt-4 flex flex-wrap gap-2">
          {[...b.patterns.approved, ...b.patterns.pending].map((p) => <Badge key={p}><span className="font-mono">{p}</span></Badge>)}
        </div>
      </div>
      <div className="flex flex-col gap-3">
        <Field label="Note (optional)" htmlFor={`note-${b.id}`}>
          <Input id={`note-${b.id}`} value={note} onChange={(e) => setNote(e.target.value)} />
        </Field>
        {error && <p className="text-sm text-danger">{error}</p>}
        <div className="flex flex-wrap gap-2">
          {b.status !== "approved" && <Button busy={busy === "approved"} onClick={() => decide("approved")}>Approve</Button>}
          {b.status === "pending" && <Button variant="danger" busy={busy === "rejected"} onClick={() => decide("rejected")}>Reject</Button>}
          {b.status === "approved" && <Button variant="danger" busy={busy === "suspended"} onClick={() => decide("suspended")}>Suspend</Button>}
        </div>
      </div>
    </article>
  );
}

export function Admin() {
  const [token, setToken] = useStoredState(TOKEN, "session");
  const [draft, setDraft] = useState("");
  const [filter, setFilter] = useState<Filter>("pending");
  const [issued, setIssued] = useState<{ company: string; key: string } | null>(null);
  // A development gateway without a token answers without one; polling stops after a 401/403.
  const overview = useAsync(() => gateway.admin.overview(token), [token], 3000);
  const buyers = useAsync(() => gateway.admin.buyers(token, filter), [token, filter]);
  const denied = overview.error instanceof ApiError && (overview.error.status === 401 || overview.error.status === 403);

  const disabled = overview.error instanceof ApiError && overview.error.code === "admin_disabled";

  if (denied) {
    const submit = (e: FormEvent) => {
      e.preventDefault();
      setToken(draft.trim() || null);
    };
    return (
      <Page title="Operator" description="Enter the gateway admin token." width="narrow">
        <Panel>
          <form onSubmit={submit} className="flex flex-col gap-5 p-6 md:p-8">
            {disabled && <Notice tone="warn" title="Admin access is disabled on this gateway">Set PERBYTE_ADMIN_TOKEN on the gateway to turn it on.</Notice>}
            <Field label="Admin token" htmlFor="admin" error={token && !disabled ? "That token was not accepted." : null}>
              <Input id="admin" type="password" autoComplete="off" value={draft} onChange={(e) => setDraft(e.target.value)} />
            </Field>
            <Button type="submit" className="self-end">Continue</Button>
          </form>
        </Panel>
      </Page>
    );
  }

  const o = overview.data;
  const pendingCount = o?.buyers.find((b) => b.status === "pending")?.n ?? 0;

  return (
    <Page title="Operator" description="Review buyers and watch sharers and payouts in real time.">
      <Panel className="mb-6 grid grid-cols-2 gap-6 p-6 md:grid-cols-5">
        {overview.loading ? Array.from({ length: 5 }, (_, i) => <Skeleton key={i} className="h-14" />) : o && (
          <>
            <Stat label="Sharers online" value={o.sharers.length} />
            <Stat label="Ticks paid" value={o.payouts.paid} sub={`${ckb(o.payouts.amount)} CKB, ${o.payouts.failed ? `${o.payouts.failed} failed` : "none failed"}`} />
            <Stat label="Payment p50" value={o.payouts.p50 != null ? `${o.payouts.p50} ms` : "-"} />
            <Stat label="Payment p95" value={o.payouts.p95 != null ? `${o.payouts.p95} ms` : "-"} />
            <Stat label="Waiting for review" value={pendingCount} />
          </>
        )}
      </Panel>

      {issued && (
        <div className="mb-6">
          <Panel className="p-5">
            <p className="mb-3 font-medium">{issued.company} is approved. Send them this API key; it is shown only once.</p>
            <CopyField id="issued" label="API key" value={issued.key} />
            <Button variant="ghost" className="mt-3" onClick={() => setIssued(null)}>Done</Button>
          </Panel>
        </div>
      )}

      <div className="grid gap-6 xl:grid-cols-[1.6fr_1fr]">
        <Panel>
          <PanelHeader
            title="Buyers"
            action={
              <div role="tablist" className="flex max-w-full gap-1 overflow-x-auto rounded-[var(--radius-control)] bg-surface-2 p-1 [scrollbar-width:none]">
                {(["pending", "approved", "rejected", "suspended"] as Filter[]).map((f) => (
                  <button
                    key={f}
                    role="tab"
                    aria-selected={filter === f}
                    onClick={() => setFilter(f)}
                    className={cx("rounded-[var(--radius-control)] px-3 py-1.5 text-sm capitalize transition-colors", filter === f ? "bg-surface text-ink" : "text-ink-3 hover:text-ink")}
                  >
                    {f}
                  </button>
                ))}
              </div>
            }
          />
          {buyers.loading ? <div className="space-y-3 p-5"><Skeleton className="h-28" /><Skeleton className="h-28" /></div>
            : buyers.error ? <div className="p-5"><Notice tone="danger" title="Could not load buyers">{buyers.error.message}</Notice></div>
            : (buyers.data ?? []).length === 0 ? <Empty icon={<Tray size={22} />} title={`No ${filter} buyers`}>Applications from the apply page land here.</Empty>
            : (
              <div className="divide-y divide-line">
                {buyers.data!.map((b) => (
                  <BuyerReview key={b.id} b={b} token={token} onDone={(key) => {
                    if (key) setIssued({ company: b.company, key });
                    buyers.reload();
                    overview.reload();
                  }} />
                ))}
              </div>
            )}
        </Panel>

        <div className="flex min-w-0 flex-col gap-6">
        <LiquidityPanel overview={o} />
        <Panel>
          <PanelHeader title="Sharers online" />
          {!o ? <div className="p-5"><Skeleton className="h-24" /></div>
            : o.sharers.length === 0 ? <Empty icon={<UsersThree size={22} />} title="No sharers connected">Sharers appear here as soon as their agent connects.</Empty>
            : (
              <ul className="divide-y divide-line">
                {o.sharers.map((s) => (
                  <li key={s.session} className="px-5 py-4 text-sm">
                    <div className="flex items-center justify-between gap-3">
                      <span className="font-mono">{shortKey(s.pubkey)}</span>
                      {s.paused ? <Badge tone="warn">{s.reason ?? "paused"}</Badge> : <Badge tone="accent">available</Badge>}
                    </div>
                    <div className="mt-2 grid grid-cols-3 gap-3 text-ink-2">
                      <span>{countryName(s.country)}</span>
                      <span className="tabular font-mono">{bytes(s.bytes)}</span>
                      <span className="tabular text-right font-mono">{ckb(s.earned)} CKB</span>
                    </div>
                    <p className="mt-1 text-ink-3">{s.ticksPaid} ticks paid | {s.streams} open | up {duration(Date.now() - s.since)}</p>
                  </li>
                ))}
              </ul>
            )}
        </Panel>
        </div>
      </div>
    </Page>
  );
}

/** Can the gateway keep paying sharers? Spendable channel balance vs. the prepaid balances it owes. */
function LiquidityPanel({ overview }: { overview: AdminOverview | undefined }) {
  const l = overview?.liquidity;
  return (
    <Panel>
      <PanelHeader title="Gateway liquidity" description="Fiber channel balance available for sharer payouts." />
      {!l ? <div className="p-5"><Skeleton className="h-16" /></div>
        : !l.ok ? <div className="p-5"><Notice tone="danger" title="Gateway node unreachable">{l.error}</Notice></div>
        : (
          <div className="flex flex-col gap-4 p-5">
            <div className="grid grid-cols-2 gap-4">
              <Stat label="Can pay out" value={`${ckb(l.spendable, 2)} CKB`} sub={`${l.ticksLeft.toLocaleString()} sharer megabytes`} />
              <Stat label="Can take in" value={`${ckb(l.receivable, 2)} CKB`} sub={`over ${l.channels} channel${l.channels === 1 ? "" : "s"}`} />
            </div>
            <p className="text-sm text-ink-3">Prepaid buyer balances: <span className="tabular font-mono text-ink-2">{ckb(overview!.buyerBalances, 2)} CKB</span></p>
            {l.ticksLeft < 1000 && (
              <Notice tone="warn" title="Payout liquidity is low">Fewer than 1,000 megabytes of sharer payouts remain. Rebalance or open a larger channel before sharers start pausing.</Notice>
            )}
          </div>
        )}
    </Panel>
  );
}
