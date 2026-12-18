import { useMemo, useState, type FormEvent } from "react";
import { Link } from "react-router";
import { ArrowsLeftRight, Browser, CheckCircle, Globe, Lightning, MagnifyingGlass, ShieldCheck, Timer, Warning } from "@phosphor-icons/react";
import { Page } from "../components/Layout.tsx";
import { Badge, Button, Empty, Field, Input, Notice, Panel, PanelHeader, Skeleton, cx } from "../components/ui.tsx";
import { ApiError, gateway, type LocalViewCountry, type LocalViewResult } from "../lib/api.ts";
import { useAsync, useStoredState } from "../lib/hooks.ts";
import { bytes, ckb, countryName, shortKey } from "../lib/format.ts";

/** Pages that differ by country (prices, language, catalogue), all in the free sandbox list. */
const EXAMPLES = [
  { label: "Where am I? (ipinfo.io)", url: "https://ipinfo.io/json" },
  { label: "Netflix home", url: "https://www.netflix.com/" },
  { label: "Spotify Premium", url: "https://www.spotify.com/premium/" },
  { label: "Apple iPhone", url: "https://www.apple.com/iphone/" },
  { label: "Steam store", url: "https://store.steampowered.com/" },
  { label: "Wikipedia", url: "https://www.wikipedia.org/" },
];

const flag = (code: string) => (/^[A-Z]{2}$/.test(code) ? String.fromCodePoint(...[...code].map((c) => 0x1f1a5 + c.charCodeAt(0))) : "🌐");
const BUYER_KEY = "perbyte.buyerKey";

interface Slot { country: string; state: "loading" | "done" | "error"; result?: LocalViewResult; error?: string }

export function LocalView() {
  const countries = useAsync(() => gateway.localview.countries(), [], 10_000);
  const usage = useAsync(() => gateway.localview.usage(), []);
  const [buyerKey] = useStoredState(BUYER_KEY);
  const [useKey, setUseKey] = useState(true);
  const [url, setUrl] = useState(EXAMPLES[0]!.url);
  const [picked, setPicked] = useState<string[]>([]);
  const [slots, setSlots] = useState<Slot[]>([]);
  const busy = slots.some((s) => s.state === "loading");
  const available = countries.data?.countries ?? [];
  const selected = picked.filter((c) => available.some((a) => a.country === c));
  const effective = selected.length ? selected : available.slice(0, 1).map((a) => a.country);
  const paid = Boolean(buyerKey && useKey);

  const toggle = (c: string) =>
    setPicked((p) => (p.includes(c) ? p.filter((x) => x !== c) : [...p.filter((x) => available.some((a) => a.country === x)), c].slice(-2)));

  async function run(e?: FormEvent) {
    e?.preventDefault();
    if (!effective.length) return;
    const target = url.trim();
    setSlots(effective.map((country) => ({ country, state: "loading" })));
    await Promise.all(effective.map(async (country, i) => {
      try {
        const result = await gateway.localview.fetch(target, country, paid ? buyerKey : null);
        setSlots((s) => s.map((x, j) => (j === i ? { country, state: "done", result } : x)));
      } catch (err) {
        const msg = err instanceof ApiError ? err.message : "The fetch failed.";
        setSlots((s) => s.map((x, j) => (j === i ? { country, state: "error", error: msg } : x)));
      }
    }));
    usage.reload();
  }

  const done = slots.filter((s) => s.state === "done").map((s) => s.result!);

  return (
    <Page
      title="LocalView"
      description={<>See a page exactly as people in another country get it. A real home connection there fetches it, the gateway checks where that connection really is, and the person sharing it is paid per MiB over Fiber while it loads.</>}
    >
      <div className="grid gap-6 lg:grid-cols-[minmax(0,1fr)_320px]">
        <Panel>
          <form onSubmit={run} className="flex flex-col gap-5 p-5">
            <Field label="Page address" htmlFor="lv-url" hint="https only. Public pages: no logins, no cookies are sent.">
              <div className="flex gap-2">
                <Input id="lv-url" type="url" required value={url} onChange={(e) => setUrl(e.target.value)} placeholder="https://www.example.com/pricing" className="min-w-0 flex-1" />
                <Button type="submit" busy={busy} disabled={!effective.length}>
                  <MagnifyingGlass size={16} weight="bold" aria-hidden /> {effective.length > 1 ? "Compare" : "Fetch"}
                </Button>
              </div>
            </Field>
            <div className="flex flex-wrap gap-2">
              {EXAMPLES.map((ex) => (
                <button key={ex.url} type="button" onClick={() => setUrl(ex.url)}
                  className={cx("rounded-full border px-3 py-1 text-xs transition-colors", url === ex.url ? "border-accent bg-accent-soft text-accent" : "border-line text-ink-2 hover:text-ink")}>
                  {ex.label}
                </button>
              ))}
            </div>
            <fieldset>
              <legend className="mb-2 text-sm font-medium text-ink">From where <span className="font-normal text-ink-3">(pick up to two to compare)</span></legend>
              {countries.loading && !countries.data ? (
                <div className="flex gap-2"><Skeleton className="h-10 w-32" /><Skeleton className="h-10 w-32" /></div>
              ) : available.length === 0 ? (
                <Notice title="No home connections are sharing right now">
                  Install the browser sharer from the <Link to="/share" className="underline">Share page</Link> and switch it on: it shows up here within a minute.
                </Notice>
              ) : (
                <div className="flex flex-wrap gap-2">
                  {available.map((c) => <CountryChip key={c.country} c={c} on={effective.includes(c.country)} onClick={() => toggle(c.country)} />)}
                </div>
              )}
            </fieldset>
          </form>
        </Panel>

        <Panel>
          <PanelHeader title="How it is paid" />
          <div className="flex flex-col gap-3 p-5 text-sm text-ink-2">
            <p>
              <b className="text-ink">{countries.data ? ckb(countries.data.pricePerMiB) : "…"} CKB per MiB</b>, billed by the byte. The sharer's own Fiber node invoices every MiB and the gateway pays it
              before more bytes flow: nobody trusts anybody for more than one MiB.
            </p>
            {buyerKey ? (
              <label className="flex items-center gap-2">
                <input type="checkbox" checked={useKey} onChange={(e) => setUseKey(e.target.checked)} />
                Bill my buyer account (any site on my allowlist)
              </label>
            ) : null}
            {!paid && (
              <p className="rounded-[var(--radius-control)] bg-surface-2 px-3 py-2">
                Free sandbox: a fixed list of public sites, paid for by the operator.
                {usage.data ? ` ${Math.max(0, usage.data.limits.fetches - usage.data.fetches)} of ${usage.data.limits.fetches} fetches left today.` : ""}{" "}
                <Link to="/buyers/apply" className="text-accent underline-offset-4 hover:underline">Get a buyer key</Link> for your own sites.
              </p>
            )}
          </div>
        </Panel>
      </div>

      {slots.length > 0 && (
        <div className={cx("mt-6 grid gap-6", slots.length > 1 && "xl:grid-cols-2")}>
          {slots.map((s) => <ResultCard key={s.country} slot={s} />)}
        </div>
      )}
      {done.length === 2 && <Differences a={done[0]!} b={done[1]!} />}
      {slots.length === 0 && (
        <Panel className="mt-6">
          <Empty icon={<Globe size={20} />} title="Pick a page and a country">
            Try "Where am I?" first: the answer is the sharer's own address, seen from the internet.
          </Empty>
        </Panel>
      )}
    </Page>
  );
}

function CountryChip({ c, on, onClick }: { c: LocalViewCountry; on: boolean; onClick: () => void }) {
  return (
    <button type="button" onClick={onClick} aria-pressed={on}
      className={cx("flex items-center gap-2 rounded-[var(--radius-control)] border px-3 py-2 text-left text-sm transition-colors",
        on ? "border-accent bg-accent-soft text-ink" : "border-line bg-surface text-ink-2 hover:border-line-strong")}>
      <span className="text-lg leading-none" aria-hidden>{flag(c.country)}</span>
      <span>
        <span className="block font-medium text-ink">{countryName(c.country)}</span>
        <span className="block text-xs text-ink-3">
          {c.sharers} home {c.sharers === 1 ? "connection" : "connections"}{c.networks.length ? ` · ${c.networks.slice(0, 2).join(", ")}` : ""}
        </span>
      </span>
    </button>
  );
}

function ResultCard({ slot }: { slot: Slot }) {
  const [raw, setRaw] = useState(false);
  if (slot.state === "loading") {
    return (
      <Panel>
        <PanelHeader title={<span>{flag(slot.country)} {countryName(slot.country)}</span>} description="A home connection there is fetching the page; every MiB is paid as it arrives." />
        <div className="flex flex-col gap-3 p-5"><Skeleton className="h-5 w-2/3" /><Skeleton className="h-5 w-1/2" /><Skeleton className="h-72 w-full" /></div>
      </Panel>
    );
  }
  if (slot.state === "error") {
    return (
      <Panel>
        <PanelHeader title={<span>{flag(slot.country)} {countryName(slot.country)}</span>} />
        <div className="p-5"><Notice tone="danger" title="Could not fetch from there">{slot.error}</Notice></div>
      </Panel>
    );
  }
  const r = slot.result!;
  const mismatch = r.exit.verified && r.exit.country !== r.country;
  return (
    <Panel>
      <PanelHeader
        title={<span>{flag(r.country)} {countryName(r.country)}</span>}
        description={<span className="break-all">{r.finalUrl}</span>}
        action={<Badge tone={r.status < 400 ? "accent" : "warn"}>HTTP {r.status}</Badge>}
      />
      <div className="grid gap-px bg-line sm:grid-cols-2">
        <Fact icon={<ShieldCheck size={16} />} label="Exit, checked by the gateway">
          {r.exit.verified ? (
            <span className={cx(mismatch && "text-warn")}>
              {flag(r.exit.country ?? "")} {r.exit.city ? `${r.exit.city}, ` : ""}{countryName(r.exit.country ?? "?")}{r.exit.network ? ` · ${r.exit.network}` : ""}
            </span>
          ) : <span className="text-ink-3">not verified (IP lookup unavailable)</span>}
          <span className="block text-xs text-ink-3">{r.exit.ip} · {r.exit.client === "browser" ? "browser sharer" : "desktop sharer"} {r.sharer}</span>
        </Fact>
        <Fact icon={<Timer size={16} />} label="Timing and size">
          {r.timing.firstByteMs} ms to first byte · {r.timing.totalMs} ms total
          <span className="block text-xs text-ink-3">{bytes(r.bytes)}{r.truncated ? " (cut at the size limit)" : ""}</span>
        </Fact>
        <Fact icon={<Globe size={16} />} label="What the page says">
          <span className="line-clamp-2">{r.facts.title ?? "(no title)"}</span>
          <span className="block text-xs text-ink-3">
            {r.facts.lang ? `language ${r.facts.lang}` : "language not declared"}{r.facts.currency ? ` · prices in ${r.facts.currency}` : ""}
            {r.facts.prices.length ? ` · ${r.facts.prices.slice(0, 3).join(", ")}` : ""}
          </span>
        </Fact>
        <Fact icon={<Lightning size={16} />} label={r.billing.mode === "sandbox" ? "Cost (paid by the sandbox)" : "Cost to you"}>
          {ckb(r.billing.costShannons)} CKB
          <span className="block text-xs text-ink-3">sharer earned {ckb(r.billing.sharerEarnedShannons)} CKB</span>
        </Fact>
      </div>
      {r.legs && r.legs.length > 1 && (
        <div className="border-t border-line px-5 py-3 text-xs">
          <p className="mb-2 font-medium text-ink-2">A sharer dropped mid-download; another one finished it</p>
          <ol className="grid gap-1 font-mono text-ink-3">
            {r.legs.map((l, i) => (
              <li key={i}>{i + 1}. {l.sharer} · {countryName(l.country)}{l.network ? ` · ${l.network}` : ""} · {bytes(l.bytes)}{l.resumedFrom ? ` from byte ${l.resumedFrom.toLocaleString()}` : ""} · {l.outcome}</li>
            ))}
          </ol>
        </div>
      )}
      {r.payments.length > 0 && (
        <div className="border-t border-line px-5 py-3">
          <p className="mb-2 flex items-center gap-1.5 text-xs font-medium text-ink-2"><CheckCircle size={14} weight="fill" className="text-accent" aria-hidden /> Fiber payments to the sharer during this fetch</p>
          <ul className="grid gap-1 font-mono text-xs text-ink-3">
            {r.payments.map((p) => (
              <li key={p.paymentHash} className="flex justify-between gap-3">
                <span>{shortKey(p.paymentHash, 10, 8)}</span>
                <span>{ckb(p.amount)} CKB{p.latencyMs !== null ? ` · ${p.latencyMs} ms` : ""}</span>
              </li>
            ))}
          </ul>
        </div>
      )}
      {r.preview ? (
        <div className="border-t border-line">
          <div className="flex items-center justify-between px-5 py-2 text-xs text-ink-3">
            <span className="flex items-center gap-1.5"><Browser size={14} aria-hidden /> Page as fetched there (scripts off; images load from your browser)</span>
            <button type="button" className="underline-offset-4 hover:underline" onClick={() => setRaw((v) => !v)}>{raw ? "Rendered" : "HTML source"}</button>
          </div>
          <iframe title={`Page fetched from ${countryName(r.country)}`} src={raw ? r.preview.rawPath : r.preview.path} sandbox="" referrerPolicy="no-referrer" className="h-[520px] w-full bg-white" />
        </div>
      ) : (
        <p className="border-t border-line px-5 py-3 text-sm text-ink-3">{r.contentType}: no preview for this type.</p>
      )}
    </Panel>
  );
}

function Fact({ icon, label, children }: { icon: React.ReactNode; label: string; children: React.ReactNode }) {
  return (
    <div className="bg-surface px-5 py-3">
      <p className="mb-1 flex items-center gap-1.5 text-xs text-ink-3"><span aria-hidden>{icon}</span>{label}</p>
      <div className="text-sm text-ink">{children}</div>
    </div>
  );
}

function Differences({ a, b }: { a: LocalViewResult; b: LocalViewResult }) {
  const rows = useMemo(() => [
    { k: "Final address", a: a.finalUrl, b: b.finalUrl },
    { k: "HTTP status", a: String(a.status), b: String(b.status) },
    { k: "Title", a: a.facts.title ?? "—", b: b.facts.title ?? "—" },
    { k: "Language", a: a.facts.lang ?? "—", b: b.facts.lang ?? "—" },
    { k: "Currency", a: a.facts.currency ?? "—", b: b.facts.currency ?? "—" },
    { k: "Prices shown", a: a.facts.prices.slice(0, 4).join(", ") || "—", b: b.facts.prices.slice(0, 4).join(", ") || "—" },
    { k: "Page size", a: bytes(a.bytes), b: bytes(b.bytes) },
    { k: "Network", a: a.exit.network ?? "—", b: b.exit.network ?? "—" },
  ], [a, b]);
  const diff = rows.filter((r) => r.a !== r.b).length;
  return (
    <Panel className="mt-6">
      <PanelHeader title={<span className="flex items-center gap-2"><ArrowsLeftRight size={16} aria-hidden /> {diff ? `${diff} differences` : "No visible differences"}</span>}
        description={`${countryName(a.country)} and ${countryName(b.country)}, same address, fetched at the same moment.`} />
      <div className="overflow-x-auto">
        <table className="w-full text-sm">
          <thead className="text-left text-xs text-ink-3">
            <tr><th className="px-5 py-2 font-medium" scope="col"></th><th className="px-5 py-2 font-medium" scope="col">{flag(a.country)} {countryName(a.country)}</th><th className="px-5 py-2 font-medium" scope="col">{flag(b.country)} {countryName(b.country)}</th></tr>
          </thead>
          <tbody>
            {rows.map((r) => (
              <tr key={r.k} className="border-t border-line">
                <th scope="row" className="whitespace-nowrap px-5 py-2 text-left font-medium text-ink-2">
                  {r.a !== r.b && <Warning size={12} weight="fill" className="mr-1 inline text-warn" aria-label="differs" />}{r.k}
                </th>
                <td className={cx("break-all px-5 py-2", r.a !== r.b ? "text-ink" : "text-ink-3")}>{r.a}</td>
                <td className={cx("break-all px-5 py-2", r.a !== r.b ? "text-ink" : "text-ink-3")}>{r.b}</td>
              </tr>
            ))}
          </tbody>
        </table>
      </div>
    </Panel>
  );
}
