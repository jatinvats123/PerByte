import { useEffect, useMemo, useRef, useState, type FormEvent } from "react";
import { Link } from "react-router";
import { ArrowsLeftRight, Browser, CheckCircle, Clock, DownloadSimple, Globe, Lightning, MagnifyingGlass, ShieldCheck, Timer, Wallet, Warning, XCircle } from "@phosphor-icons/react";
import { preimageMatches } from "@perbyte/protocol/receipts";
import { Page } from "../components/Layout.tsx";
import { Badge, Button, Empty, Field, Input, Notice, Panel, PanelHeader, Skeleton, cx } from "../components/ui.tsx";
import {
  ApiError,
  EXTENSION_ZIP,
  gateway,
  type LocalViewCountry,
  type LocalViewOrderTick,
  type LocalViewReceipt,
  type LocalViewResult,
  type LocalViewShowcase,
} from "../lib/api.ts";
import { useAsync, useNow, useStoredState } from "../lib/hooks.ts";
import { ago, bytes, ckb, countryName, shortKey } from "../lib/format.ts";
import { loadBuyerWalletBundle, type BuyerWalletController, type WalletSnapshot } from "../lib/wallet.ts";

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

interface Slot {
  country: string;
  state: "loading" | "done" | "error";
  progress?: string;
  result?: LocalViewResult;
  ticks?: LocalViewOrderTick[];
  error?: string;
}

const INITIAL_WALLET: WalletSnapshot = {
  phase: "idle",
  detail: null,
  error: null,
  pubkey: null,
  address: null,
  onchainShannons: null,
  channelLocalShannons: null,
  channelRemoteShannons: null,
  channelId: null,
  channelState: null,
  fundingTx: null,
  hubConnected: false,
};

function hostOf(url: string): string {
  try { return new URL(url).hostname; } catch { return url; }
}

async function runOrderWithRetry(orderId: string) {
  for (let attempt = 0; attempt < 12; attempt++) {
    try {
      return await gateway.localview.runOrder(orderId);
    } catch (err) {
      if (err instanceof ApiError && err.code === "invoices_not_received" && attempt < 11) {
        await new Promise((r) => setTimeout(r, 500));
        continue;
      }
      throw err;
    }
  }
  throw new ApiError(409, "invoices_not_received", "Hold payments did not arrive at the gateway in time.");
}

export function LocalView() {
  const countries = useAsync(() => gateway.localview.countries(), [], 10_000);
  const recent = useAsync(() => gateway.localview.recent(), [], 30_000);
  const usage = useAsync(() => gateway.localview.usage(), []);
  const now = useNow(30_000);
  const [buyerKey] = useStoredState(BUYER_KEY);
  const [useKey, setUseKey] = useState(true);
  const [walletMode, setWalletMode] = useState(false);
  const [walletSnap, setWalletSnap] = useState<WalletSnapshot>(INITIAL_WALLET);
  const [walletBootError, setWalletBootError] = useState<string | null>(null);
  const [hubPubkey, setHubPubkey] = useState<string | null>(null);
  const walletRef = useRef<BuyerWalletController | null>(null);
  const unsubRef = useRef<(() => void) | null>(null);

  const [url, setUrl] = useState(EXAMPLES[0]!.url);
  const [picked, setPicked] = useState<string[]>([]);
  const [slots, setSlots] = useState<Slot[]>([]);
  const busy = slots.some((s) => s.state === "loading");
  const available = countries.data?.countries ?? [];
  const selected = picked.filter((c) => available.some((a) => a.country === c));
  const effective = selected.length ? selected : available.slice(0, 1).map((a) => a.country);
  const buyerWalletEnabled = Boolean(countries.data?.buyerWallet?.enabled);
  const maxMiB = Math.max(1, Math.ceil((countries.data?.maxBytes ?? 4 * 1024 * 1024) / (1024 * 1024)));
  const usingWallet = buyerWalletEnabled && walletMode;
  const paid = !usingWallet && Boolean(buyerKey && useKey);
  const recentFetches = recent.data?.fetches ?? [];
  const offline = !countries.loading && available.length === 0;

  useEffect(() => {
    return () => {
      unsubRef.current?.();
      unsubRef.current = null;
      void walletRef.current?.stop();
      walletRef.current = null;
    };
  }, []);

  async function startBuyerWallet() {
    setWalletMode(true);
    setWalletBootError(null);
    if (walletRef.current) {
      await walletRef.current.start();
      return;
    }
    setWalletSnap({ ...INITIAL_WALLET, phase: "starting", detail: "Loading testnet Fiber wallet…" });
    try {
      const [bundle, net] = await Promise.all([loadBuyerWalletBundle(), gateway.network()]);
      if (!net.hubWss || !net.hubPubkey) {
        throw new Error("This gateway does not advertise a browser-reachable Fiber hub yet.");
      }
      setHubPubkey(net.hubPubkey);
      const ctrl = bundle.createWallet({
        apiBase: "",
        hubWss: net.hubWss,
        hubPubkey: net.hubPubkey,
        channelCkb: countries.data?.buyerWallet?.channelCkb ?? net.buyerWallet?.channelCkb ?? 300,
      });
      walletRef.current = ctrl;
      unsubRef.current = ctrl.subscribe((s) => setWalletSnap(s));
      await ctrl.start();
    } catch (err) {
      const msg = err instanceof Error ? err.message : "Could not start the Fiber wallet.";
      setWalletBootError(msg);
      setWalletSnap((s) => ({ ...s, phase: "error", error: msg, detail: null }));
    }
  }

  function exportWalletBackup() {
    const json = walletRef.current?.exportBackup();
    if (!json) return;
    const blob = new Blob([json], { type: "application/json" });
    const href = URL.createObjectURL(blob);
    const a = document.createElement("a");
    a.href = href;
    a.download = "perbyte-buyer-wallet-testnet.json";
    a.click();
    setTimeout(() => URL.revokeObjectURL(href), 1_000);
  }

  const recordedByCountry = useMemo(() => {
    const groups = new Map<string, LocalViewShowcase[]>();
    for (const f of recentFetches) {
      const list = groups.get(f.country) ?? [];
      list.push(f);
      groups.set(f.country, list);
    }
    return [...groups.entries()];
  }, [recentFetches]);

  const toggle = (c: string) =>
    setPicked((p) => {
      const base = p.length ? p.filter((x) => available.some((a) => a.country === x)) : effective;
      return base.includes(c) ? base.filter((x) => x !== c) : [...base, c].slice(-2);
    });

  async function run(e?: FormEvent) {
    e?.preventDefault();
    if (!effective.length) return;
    const target = url.trim();

    if (usingWallet) {
      if (!walletRef.current || walletSnap.phase !== "ready" || !hubPubkey) return;
      setSlots(effective.map((country) => ({ country, state: "loading", progress: "Creating per-MiB order…" })));
      try {
        const order = await gateway.localview.order(target, effective);
        const perCountry = Math.max(1, Math.round(order.invoices.length / order.countries.length));
        setSlots(effective.map((country) => ({
          country,
          state: "loading",
          progress: `Locking ${perCountry} MiB from your Fiber wallet (unused MiB refund immediately)…`,
        })));
        await walletRef.current.payHoldInvoices(order.invoices, { hubPubkey, hopHints: order.hopHints });
        setSlots(effective.map((country) => ({
          country,
          state: "loading",
          progress: "Locked. Fetching through the home connection and settling delivered MiB…",
        })));
        const ran = await runOrderWithRetry(order.orderId);
        setSlots(effective.map((country) => {
          const item = ran.results.find((r) => r.country === country);
          const ticks = ran.ticks.filter((t) => t.country === country);
          if (item?.ok && item.result) {
            return { country, state: "done", result: item.result, ticks };
          }
          return {
            country,
            state: "error",
            error: item?.error ?? "The fetch did not complete; every locked MiB was refunded.",
            ticks,
          };
        }));
        void walletRef.current.refresh();
      } catch (err) {
        const msg = err instanceof ApiError ? err.message : err instanceof Error ? err.message : "The wallet fetch failed.";
        setSlots(effective.map((country) => ({ country, state: "error", error: msg })));
        void walletRef.current?.refresh();
      }
      recent.reload();
      return;
    }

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
    recent.reload();
  }

  const done = slots.filter((s) => s.state === "done").map((s) => s.result!);
  const submitDisabled = !effective.length || (usingWallet && walletSnap.phase !== "ready");

  return (
    <Page
      title="LocalView"
      description={<>See a page exactly as people in another country get it. A real home connection there fetches it, the gateway checks where that connection really is, and the person sharing it is paid per MiB over Fiber while it loads.</>}
    >
      {offline ? (
        <div className="flex flex-col gap-6">
          <Notice title="No home sharer is online right now">
            {recordedByCountry.length > 0
              ? "Showing the latest recorded fetches from real home connections, with verifiable Fiber payment receipts. Nothing below is live."
              : "No recorded fetches are saved yet. Start the browser sharer below to bring your country online."}
          </Notice>

          {recent.loading && !recent.data ? (
            <Panel><div className="flex flex-col gap-3 p-5"><Skeleton className="h-6 w-1/3" /><Skeleton className="h-64 w-full" /></div></Panel>
          ) : recordedByCountry.length > 0 ? (
            <div className={cx("grid gap-6", recordedByCountry.length > 1 && "xl:grid-cols-2")}>
              {recordedByCountry.map(([code, fetches]) => (
                <RecordedCard key={code} fetches={fetches} now={now} offline />
              ))}
            </div>
          ) : null}

          <BecomeSharerCard />
        </div>
      ) : (
        <>
          <div className="grid gap-6 lg:grid-cols-[minmax(0,1fr)_340px]">
            <Panel>
              <form onSubmit={run} className="flex flex-col gap-5 p-5">
                <Field label="Page address" htmlFor="lv-url" hint="https only. Public pages: no logins, no cookies are sent.">
                  <div className="flex gap-2">
                    <Input id="lv-url" type="url" required value={url} onChange={(e) => setUrl(e.target.value)} placeholder="https://www.example.com/pricing" className="min-w-0 flex-1" />
                    <Button type="submit" busy={busy} disabled={submitDisabled}>
                      <MagnifyingGlass size={16} weight="bold" aria-hidden />{" "}
                      {usingWallet ? (effective.length > 1 ? "Compare & pay" : "Fetch & pay") : effective.length > 1 ? "Compare" : "Fetch"}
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
                  ) : (
                    <div className="flex flex-wrap gap-2">
                      {available.map((c) => <CountryChip key={c.country} c={c} on={effective.includes(c.country)} onClick={() => toggle(c.country)} />)}
                    </div>
                  )}
                </fieldset>
              </form>
            </Panel>

            <Panel>
              <PanelHeader
                title="How it is paid"
                action={usingWallet ? <Badge tone="accent">Fiber wallet · testnet</Badge> : undefined}
              />
              <div className="flex flex-col gap-3 p-5 text-sm text-ink-2">
                <p>
                  <b className="text-ink">{countries.data ? ckb(countries.data.pricePerMiB) : "…"} CKB per MiB</b>, billed by the byte. The sharer's own Fiber node invoices every MiB and the gateway pays it
                  before more bytes flow: nobody trusts anybody for more than one MiB.
                </p>

                {usingWallet ? (
                  <BuyerWalletCard
                    snap={walletSnap}
                    bootError={walletBootError}
                    maxMiB={maxMiB}
                    onRetry={() => void startBuyerWallet()}
                    onBackup={exportWalletBackup}
                    onUseSandbox={() => setWalletMode(false)}
                  />
                ) : (
                  <>
                    {buyerWalletEnabled && (
                      <div className="rounded-[var(--radius-control)] border border-accent/30 bg-accent-soft/40 p-3">
                        <p className="mb-2 text-xs text-ink-2">
                          Pay directly from a Fiber wallet in this browser tab (testnet). Locks up to {maxMiB} MiB, pays only for what arrives, and refunds the rest immediately.
                        </p>
                        <Button type="button" variant="secondary" className="w-full" onClick={() => void startBuyerWallet()}>
                          <Wallet size={16} weight="bold" aria-hidden /> Pay with my own Fiber wallet (testnet)
                        </Button>
                      </div>
                    )}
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
                  </>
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

          {recentFetches.length > 0 && <RecentVerifiedSection fetches={recentFetches} now={now} />}
          <div className="mt-6"><BecomeSharerCard /></div>
        </>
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

function BecomeSharerCard() {
  return (
    <Panel>
      <PanelHeader
        title="Become the sharer"
        description="Add your country to LocalView from Chrome in a few minutes. No CKB needed: the deposit is sponsored on testnet."
      />
      <div className="flex flex-col gap-4 p-5 text-sm text-ink-2">
        <ol className="flex flex-col gap-2">
          <li>1. <a href={EXTENSION_ZIP} download className="font-medium text-accent underline-offset-4 hover:underline">Download the sharer extension</a> and unzip it.</li>
          <li>2. Open <code className="rounded bg-surface-2 px-1 font-mono text-xs text-ink">chrome://extensions</code> → turn on <span className="text-ink">Developer mode</span> → choose <span className="text-ink">Load unpacked</span>.</li>
          <li>3. Click the PerByte icon and switch sharing on.</li>
        </ol>
        <p className="text-ink-2">
          Within a few minutes your own country appears in LocalView, so you can fetch a page through your own connection and watch your extension get paid per MiB.
        </p>
        <div className="flex flex-wrap gap-3">
          <a href={EXTENSION_ZIP} download className="inline-flex h-10 items-center gap-2 rounded-[var(--radius-control)] bg-accent px-4 text-sm font-medium text-accent-ink hover:bg-accent-hover">
            <DownloadSimple size={16} weight="bold" aria-hidden /> Download extension (.zip)
          </a>
          <Link to="/share" className="inline-flex h-10 items-center rounded-[var(--radius-control)] border border-line-strong px-4 text-sm font-medium text-ink hover:border-ink-3">
            Desktop agent instead
          </Link>
        </div>
      </div>
    </Panel>
  );
}

function VerifiableReceiptRow({ receipt }: { receipt: LocalViewReceipt }) {
  const [checked, setChecked] = useState<"idle" | "ok" | "bad">("idle");
  const verify = () => {
    if (!receipt.preimage) return;
    setChecked(preimageMatches(receipt.preimage, receipt.paymentHash) ? "ok" : "bad");
  };

  return (
    <li className="flex flex-wrap items-center justify-between gap-x-3 gap-y-1.5 py-1">
      <div className="min-w-0 font-mono text-xs text-ink-3">
        <span className="text-ink-2">{shortKey(receipt.paymentHash, 10, 8)}</span>
        <span className="ml-2">{ckb(receipt.amount)} CKB{receipt.latencyMs !== null ? ` · ${receipt.latencyMs} ms` : ""}</span>
        {checked === "ok" && receipt.preimage && (
          <span className="block text-[11px] text-accent">sha256({shortKey(receipt.preimage, 8, 6)}) = payment hash</span>
        )}
      </div>
      <div className="shrink-0">
        {checked === "ok" ? (
          <span className="inline-flex items-center gap-1 text-xs font-medium text-accent"><CheckCircle size={14} weight="fill" aria-hidden /> Verified</span>
        ) : checked === "bad" ? (
          <span className="inline-flex items-center gap-1 text-xs font-medium text-danger"><XCircle size={14} weight="fill" aria-hidden /> Mismatch</span>
        ) : receipt.preimage ? (
          <button
            type="button"
            onClick={verify}
            className="inline-flex h-7 items-center gap-1 rounded-[var(--radius-control)] border border-line-strong bg-surface px-2.5 text-xs font-medium text-ink transition-colors hover:border-accent hover:text-accent"
          >
            <ShieldCheck size={13} weight="bold" aria-hidden /> Verify
          </button>
        ) : (
          <span className="text-xs text-ink-3">awaiting preimage</span>
        )}
      </div>
    </li>
  );
}

function RecordedCard({ fetches, now, offline }: { fetches: LocalViewShowcase[]; now: number; offline: boolean }) {
  const [selectedId, setSelectedId] = useState(fetches[0]!.id);
  const [raw, setRaw] = useState(false);
  const f = fetches.find((x) => x.id === selectedId) ?? fetches[0]!;

  return (
    <Panel>
      <PanelHeader
        title={
          <span className="inline-flex flex-wrap items-center gap-2">
            <span>{flag(f.country)} {countryName(f.country)}</span>
            <Badge tone="warn"><span className="inline-flex items-center gap-1"><Clock size={12} weight="bold" aria-hidden /> Recorded</span></Badge>
          </span>
        }
        description={
          <>
            <span className="block text-ink-2">
              Recorded {ago(f.recordedAt, now)}
              {offline ? ` · no home sharer is online in ${countryName(f.country)} right now` : ""}
            </span>
            <span className="block break-all text-xs text-ink-3">{f.finalUrl}</span>
          </>
        }
        action={<Badge tone={f.status < 400 ? "accent" : "warn"}>HTTP {f.status}</Badge>}
      />

      {fetches.length > 1 && (
        <div className="flex flex-wrap items-center gap-2 border-b border-line bg-surface-2/60 px-5 py-2.5 text-xs">
          <span className="text-ink-3">Recorded fetches:</span>
          {fetches.map((item) => (
            <button
              key={item.id}
              type="button"
              onClick={() => { setSelectedId(item.id); setRaw(false); }}
              className={cx(
                "rounded-full border px-2.5 py-0.5 transition-colors",
                item.id === f.id ? "border-accent bg-accent-soft text-accent" : "border-line bg-surface text-ink-2 hover:text-ink",
              )}
            >
              {hostOf(item.url)} · {ago(item.recordedAt, now)}
            </button>
          ))}
        </div>
      )}

      <div className="grid gap-px bg-line sm:grid-cols-3">
        <Fact icon={<ShieldCheck size={16} />} label="Recorded exit">
          {f.exit.verified ? (
            <span>{flag(f.exit.country ?? "")} {f.exit.city ? `${f.exit.city}, ` : ""}{countryName(f.exit.country ?? "?")}{f.exit.network ? ` · ${f.exit.network}` : ""}</span>
          ) : (
            <span className="text-ink-3">{f.exit.network ?? "IP lookup unavailable"}</span>
          )}
          <span className="block text-xs text-ink-3">{f.exit.ip} · {f.exit.client === "browser" ? "browser sharer" : "desktop sharer"} {f.sharer}</span>
        </Fact>
        <Fact icon={<Timer size={16} />} label="Timing and size">
          {f.timing.firstByteMs} ms to first byte · {f.timing.totalMs} ms total
          <span className="block text-xs text-ink-3">{bytes(f.bytes)}</span>
        </Fact>
        <Fact icon={<Globe size={16} />} label="What the page said">
          <span className="line-clamp-2">{f.facts.title ?? "(no title)"}</span>
          <span className="block text-xs text-ink-3">
            {f.facts.lang ? `language ${f.facts.lang}` : "language not declared"}{f.facts.currency ? ` · prices in ${f.facts.currency}` : ""}
            {f.facts.prices.length ? ` · ${f.facts.prices.slice(0, 3).join(", ")}` : ""}
          </span>
        </Fact>
      </div>

      {f.legs.length > 1 && (
        <div className="border-t border-line px-5 py-3 text-xs">
          <p className="mb-2 font-medium text-ink-2">A sharer dropped mid-download; another one finished it</p>
          <ol className="grid gap-1 font-mono text-ink-3">
            {f.legs.map((l, i) => (
              <li key={i}>{i + 1}. {l.sharer} · {countryName(l.country)}{l.network ? ` · ${l.network}` : ""} · {bytes(l.bytes)}{l.resumedFrom ? ` from byte ${l.resumedFrom.toLocaleString()}` : ""} · {l.outcome}</li>
            ))}
          </ol>
        </div>
      )}

      {f.receipts.length > 0 && (
        <div className="border-t border-line px-5 py-3">
          <p className="mb-1.5 flex items-center gap-1.5 text-xs font-medium text-ink-2">
            <Lightning size={14} weight="fill" className="text-accent" aria-hidden /> Fiber receipts settled during this recorded fetch
          </p>
          <ul className="divide-y divide-line">
            {f.receipts.map((rc) => <VerifiableReceiptRow key={`${f.id}-${rc.paymentHash}`} receipt={rc} />)}
          </ul>
        </div>
      )}

      {f.preview ? (
        <div className="border-t border-line">
          <div className="flex items-center justify-between px-5 py-2 text-xs text-ink-3">
            <span className="flex items-center gap-1.5"><Browser size={14} aria-hidden /> Recorded preview (scripts off; images load from your browser)</span>
            <button type="button" className="underline-offset-4 hover:underline" onClick={() => setRaw((v) => !v)}>{raw ? "Rendered" : "HTML source"}</button>
          </div>
          <iframe title={`Recorded page fetched from ${countryName(f.country)}`} src={raw ? f.preview.rawPath : f.preview.path} sandbox="" referrerPolicy="no-referrer" className="h-[520px] w-full bg-white" />
        </div>
      ) : (
        <p className="border-t border-line px-5 py-3 text-sm text-ink-3">
          {f.bytes > 1024 * 1024 ? "Preview omitted (recorded page exceeded the 1 MiB archive cap)." : `${f.contentType}: no preview for this type.`}
        </p>
      )}
    </Panel>
  );
}

function RecentVerifiedSection({ fetches, now }: { fetches: LocalViewShowcase[]; now: number }) {
  const [expanded, setExpanded] = useState<string | null>(null);
  return (
    <section className="mt-8">
      <Panel>
        <PanelHeader
          title="Recent verified fetches"
          description="Recorded sandbox fetches from real home connections, each with Fiber payment receipts you can verify in this browser."
        />
        <ul className="divide-y divide-line">
          {fetches.map((f) => {
            const isOpen = expanded === f.id;
            return (
              <li key={f.id} className="px-5 py-4">
                <div className="flex flex-wrap items-center justify-between gap-3">
                  <div className="min-w-0">
                    <div className="flex flex-wrap items-center gap-2 text-sm">
                      <span className="font-medium text-ink">{flag(f.country)} {countryName(f.country)}</span>
                      <Badge tone="warn">Recorded {ago(f.recordedAt, now)}</Badge>
                      <span className="truncate font-mono text-xs text-ink-3">{hostOf(f.finalUrl)}</span>
                    </div>
                    <p className="mt-1 text-xs text-ink-3">
                      {f.facts.title ? `${f.facts.title} · ` : ""}
                      {f.exit.network ? `${f.exit.network} · ` : ""}
                      {bytes(f.bytes)} · {f.timing.firstByteMs} ms TTFB / {f.timing.totalMs} ms total
                      {f.facts.prices.length ? ` · ${f.facts.prices.slice(0, 2).join(", ")}` : ""}
                      {f.receipts.length ? ` · ${f.receipts.length} Fiber ${f.receipts.length === 1 ? "receipt" : "receipts"}` : ""}
                    </p>
                  </div>
                  <Button variant="secondary" type="button" onClick={() => setExpanded(isOpen ? null : f.id)}>
                    {isOpen ? "Hide" : "Inspect & verify"}
                  </Button>
                </div>
                {isOpen && (
                  <div className="mt-4">
                    <RecordedCard fetches={[f]} now={now} offline={false} />
                  </div>
                )}
              </li>
            );
          })}
        </ul>
      </Panel>
    </section>
  );
}

function BuyerWalletCard({
  snap,
  bootError,
  maxMiB,
  onRetry,
  onBackup,
  onUseSandbox,
}: {
  snap: WalletSnapshot;
  bootError: string | null;
  maxMiB: number;
  onRetry: () => void;
  onBackup: () => void;
  onUseSandbox: () => void;
}) {
  const [saved, setSaved] = useState(false);
  const error = snap.error ?? bootError;
  const label: Record<WalletSnapshot["phase"], { text: string; tone: "neutral" | "accent" | "warn" | "danger" }> = {
    idle: { text: "Starting", tone: "neutral" },
    starting: { text: "Starting", tone: "warn" },
    funding: { text: "Funding (testnet)", tone: "warn" },
    opening: { text: "Opening channel (~1–2 min)", tone: "warn" },
    ready: { text: "Ready (testnet)", tone: "accent" },
    error: { text: "Needs attention", tone: "danger" },
  };
  const badge = label[snap.phase];

  const handleBackup = () => {
    onBackup();
    setSaved(true);
    setTimeout(() => setSaved(false), 2_000);
  };

  return (
    <div className="flex flex-col gap-3 rounded-[var(--radius-control)] border border-line-strong bg-surface-2/60 p-3.5 text-xs">
      <div className="flex flex-wrap items-center justify-between gap-2">
        <span className="inline-flex items-center gap-1.5 font-medium text-ink">
          <Wallet size={15} weight="bold" className="text-accent" aria-hidden /> Your Fiber wallet (testnet)
        </span>
        <Badge tone={badge.tone}>{badge.text}</Badge>
      </div>

      {snap.detail && !error && <p className="text-ink-2">{snap.detail}</p>}

      {error && (
        <Notice tone="danger" title="Wallet setup paused">
          <p>{error}</p>
          <div className="mt-2">
            <Button type="button" variant="secondary" onClick={onRetry}>Retry</Button>
          </div>
        </Notice>
      )}

      {(snap.channelLocalShannons !== null || snap.onchainShannons !== null) && (
        <div className="grid grid-cols-2 gap-2 rounded-[var(--radius-control)] border border-line bg-surface px-3 py-2">
          <div>
            <span className="block text-[11px] text-ink-3">Channel balance</span>
            <span className="font-mono text-sm font-medium text-ink">
              {snap.channelLocalShannons !== null ? `${ckb(snap.channelLocalShannons)} CKB` : "Opening…"}
            </span>
          </div>
          <div>
            <span className="block text-[11px] text-ink-3">On-chain (testnet)</span>
            <span className="font-mono text-sm text-ink-2">
              {snap.onchainShannons !== null ? `${ckb(snap.onchainShannons)} CKB` : "—"}
            </span>
          </div>
        </div>
      )}

      <p className="text-ink-3">
        Each fetch locks up to {maxMiB} MiB from this tab's Fiber wallet, pays only for the MiB delivered, and refunds the rest immediately. Testnet only.
      </p>

      <div className="flex flex-wrap items-center justify-between gap-2 pt-0.5">
        <button
          type="button"
          onClick={handleBackup}
          disabled={!snap.pubkey && !snap.address}
          className="inline-flex h-8 items-center gap-1.5 rounded-[var(--radius-control)] border border-line-strong bg-surface px-2.5 text-xs font-medium text-ink transition-colors hover:border-ink-3 disabled:opacity-50"
        >
          <DownloadSimple size={13} weight="bold" aria-hidden /> {saved ? "Backup saved" : "Export backup"}
        </button>
        <button type="button" onClick={onUseSandbox} className="text-xs text-ink-3 underline-offset-4 hover:text-ink hover:underline">
          Use free sandbox instead
        </button>
      </div>
    </div>
  );
}

function WalletTickRow({ tick }: { tick: LocalViewOrderTick }) {
  const [checked, setChecked] = useState<"idle" | "ok" | "bad">("idle");
  const verify = () => {
    if (!tick.preimage) return;
    setChecked(preimageMatches(tick.preimage, tick.paymentHash) ? "ok" : "bad");
  };

  return (
    <tr className="border-t border-line">
      <td className="whitespace-nowrap py-2 pr-3 font-mono text-ink-2">MiB {tick.seq}</td>
      <td className="whitespace-nowrap py-2 pr-3">
        {tick.status === "settled" ? (
          <Badge tone="accent">Locked → Paid</Badge>
        ) : (
          <Badge tone="neutral">Locked → Refunded</Badge>
        )}
      </td>
      <td className="py-2 pr-3 font-mono text-ink-3">
        <span className="text-ink-2">{shortKey(tick.paymentHash, 10, 8)}</span>
        {tick.preimage && (
          <span className="block text-[11px] text-ink-3">preimage {shortKey(tick.preimage, 8, 6)}</span>
        )}
        {checked === "ok" && tick.preimage && (
          <span className="block text-[11px] text-accent">sha256(preimage) = payment hash</span>
        )}
      </td>
      <td className="whitespace-nowrap py-2 text-right">
        {tick.status === "refunded" ? (
          <span className="text-ink-3">Refunded</span>
        ) : checked === "ok" ? (
          <span className="inline-flex items-center gap-1 font-medium text-accent"><CheckCircle size={14} weight="fill" aria-hidden /> Verified</span>
        ) : checked === "bad" ? (
          <span className="inline-flex items-center gap-1 font-medium text-danger"><XCircle size={14} weight="fill" aria-hidden /> Mismatch</span>
        ) : tick.preimage ? (
          <button
            type="button"
            onClick={verify}
            className="inline-flex h-7 items-center gap-1 rounded-[var(--radius-control)] border border-line-strong bg-surface px-2.5 text-xs font-medium text-ink transition-colors hover:border-accent hover:text-accent"
          >
            <ShieldCheck size={13} weight="bold" aria-hidden /> Verify
          </button>
        ) : (
          <span className="text-ink-3">—</span>
        )}
      </td>
    </tr>
  );
}

function WalletTicksPanel({ ticks }: { ticks: LocalViewOrderTick[] }) {
  const locked = ticks.length;
  const paidCount = ticks.filter((t) => t.status === "settled").length;
  const refundedCount = locked - paidCount;

  return (
    <div className="border-t border-line px-5 py-3.5">
      <div className="mb-2 flex flex-wrap items-center justify-between gap-2">
        <p className="flex items-center gap-1.5 text-xs font-medium text-ink">
          <Wallet size={14} weight="bold" className="text-accent" aria-hidden />
          {locked} MiB locked, {paidCount} paid, {refundedCount} refunded
        </p>
        <Badge tone="accent">Fiber wallet · testnet</Badge>
      </div>
      <div className="overflow-x-auto">
        <table className="w-full text-left text-xs">
          <thead className="text-ink-3">
            <tr>
              <th className="py-1.5 pr-3 font-medium" scope="col">Chunk</th>
              <th className="py-1.5 pr-3 font-medium" scope="col">State</th>
              <th className="py-1.5 pr-3 font-medium" scope="col">Payment hash &amp; preimage</th>
              <th className="py-1.5 text-right font-medium" scope="col">Proof</th>
            </tr>
          </thead>
          <tbody>
            {ticks.map((tick) => <WalletTickRow key={`${tick.country}-${tick.seq}-${tick.paymentHash}`} tick={tick} />)}
          </tbody>
        </table>
      </div>
    </div>
  );
}

function ResultCard({ slot }: { slot: Slot }) {
  const [raw, setRaw] = useState(false);
  if (slot.state === "loading") {
    return (
      <Panel>
        <PanelHeader
          title={<span>{flag(slot.country)} {countryName(slot.country)}</span>}
          description={slot.progress ?? "A home connection there is fetching the page; every MiB is paid as it arrives."}
        />
        <div className="flex flex-col gap-3 p-5"><Skeleton className="h-5 w-2/3" /><Skeleton className="h-5 w-1/2" /><Skeleton className="h-72 w-full" /></div>
      </Panel>
    );
  }
  if (slot.state === "error") {
    return (
      <Panel>
        <PanelHeader title={<span>{flag(slot.country)} {countryName(slot.country)}</span>} />
        <div className="p-5"><Notice tone="danger" title="Could not fetch from there">{slot.error}</Notice></div>
        {slot.ticks && slot.ticks.length > 0 && <WalletTicksPanel ticks={slot.ticks} />}
      </Panel>
    );
  }
  const r = slot.result!;
  const mismatch = r.exit.verified && r.exit.country !== r.country;
  const billingLabel = r.billing.mode === "sandbox"
    ? "Cost (paid by the sandbox)"
    : r.billing.mode === "wallet"
      ? "Cost (paid from your Fiber wallet)"
      : "Cost to you";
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
        <Fact icon={<Lightning size={16} />} label={billingLabel}>
          {ckb(r.billing.costShannons)} CKB
          <span className="block text-xs text-ink-3">sharer earned {ckb(r.billing.sharerEarnedShannons)} CKB</span>
        </Fact>
      </div>
      {slot.ticks && slot.ticks.length > 0 && <WalletTicksPanel ticks={slot.ticks} />}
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
