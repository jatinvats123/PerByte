import { useMemo, useState } from "react";
import { CheckCircle, Cube, Receipt, ShieldCheck, Warning, XCircle } from "@phosphor-icons/react";
import { decodeAnchor, preimageMatches, summarize, utcDay, type Receipt as ProtoReceipt } from "@perbyte/protocol/receipts";
import { Page } from "../components/Layout.tsx";
import { Badge, Button, Empty, Panel, PanelHeader, Skeleton, Stat, cx } from "../components/ui.tsx";
import { gateway, type LiveAnchor, type LiveReceipt, type LiveRules } from "../lib/api.ts";
import { useAsync } from "../lib/hooks.ts";
import { ago, ckb, CATEGORY_LABELS, countryName, shortKey } from "../lib/format.ts";

/** Public CKB testnet RPC (CORS-open): anchors are checked against the chain from this browser. */
const CKB_RPC = "https://testnet.ckbapp.dev/";

async function txOutputs(hash: string): Promise<{ lockArgs: string; data: string }[] | null> {
  const r = await fetch(CKB_RPC, { method: "POST", headers: { "content-type": "application/json" }, body: JSON.stringify({ jsonrpc: "2.0", id: 1, method: "get_transaction", params: [hash] }) });
  const j = (await r.json()) as { result?: { transaction?: { outputs: { lock: { args: string } }[]; outputs_data: string[] }; tx_status?: { status: string } } };
  const tx = j.result?.transaction;
  if (!tx || j.result?.tx_status?.status !== "committed") return null;
  return tx.outputs.map((o, i) => ({ lockArgs: o.lock.args, data: tx.outputs_data[i] ?? "0x" }));
}

async function allReceipts(query: string, onPage?: (n: number) => void): Promise<LiveReceipt[]> {
  const out: LiveReceipt[] = [];
  let next: string | null = null;
  do {
    const page = await gateway.live.receipts(`${query}&limit=5000${next ? `&after=${encodeURIComponent(next)}` : ""}`);
    out.push(...page.receipts);
    next = page.next;
    onPage?.(out.length);
  } while (next);
  return out;
}

const toProto = (r: LiveReceipt): ProtoReceipt => ({ paymentHash: r.paymentHash, preimage: r.preimage, amount: r.amount, sharer: r.sharer, settledAt: r.settledAt });
const dayLabel = (d: number) => `${Math.floor(d / 10000)}-${String(Math.floor(d / 100) % 100).padStart(2, "0")}-${String(d % 100).padStart(2, "0")}`;

function hoursLabel(r: LiveRules): string {
  if (r.allowedHours.length === 0) return "any hour";
  const ranges: string[] = [];
  let start = r.allowedHours[0]!;
  let prev = start;
  for (const h of [...r.allowedHours.slice(1), -1]) {
    if (h === prev + 1) { prev = h; continue; }
    ranges.push(start === prev ? `${String(start).padStart(2, "0")}h` : `${String(start).padStart(2, "0")}-${String(prev + 1).padStart(2, "0")}h`);
    start = prev = h;
  }
  const off = r.utcOffsetMin;
  const tz = `UTC${off >= 0 ? "+" : "−"}${Math.floor(Math.abs(off) / 60)}${Math.abs(off) % 60 ? ":" + String(Math.abs(off) % 60).padStart(2, "0") : ""}`;
  return `${ranges.join(", ")} (${tz})`;
}

type Check = { state: "idle" } | { state: "running"; step: string } | { state: "done"; receipts: { ok: number; total: number }; anchors: { hash: string; ok: boolean; why?: string }[] } | { state: "error"; message: string };

export function Live() {
  const live = useAsync(() => gateway.live.summary(), [], 10_000);
  const [check, setCheck] = useState<Check>({ state: "idle" });
  const d = live.data;
  const explorer = d?.explorer ?? "https://testnet.explorer.nervos.org";
  const tx = (h: string, label?: string) => (
    <a href={`${explorer}/transaction/${h}`} target="_blank" rel="noreferrer" className="font-mono text-accent underline-offset-4 hover:underline">{label ?? shortKey(h, 8, 6)}</a>
  );
  const committedAnchors = useMemo(() => (d?.anchors ?? []).filter((a) => a.txHash && a.status !== "failed"), [d]);
  // Newest day first; within a day, the latest cut-off first (the API lists them in write order).
  const anchorsByDay = useMemo(() => [...(d?.anchors ?? [])].sort((a, b) => b.day - a.day || b.upTo - a.upTo || b.createdAt - a.createdAt), [d]);

  async function verifyHere() {
    try {
      setCheck({ state: "running", step: "downloading receipts" });
      const upTo = d?.totals.last ?? Date.now();
      const receipts = await allReceipts(`upTo=${upTo}`, (n) => setCheck({ state: "running", step: `downloading receipts (${n.toLocaleString()})` }));
      setCheck({ state: "running", step: `hashing ${receipts.length.toLocaleString()} preimages` });
      const ok = receipts.filter((r) => preimageMatches(r.preimage, r.paymentHash)).length;
      const anchors: { hash: string; ok: boolean; why?: string }[] = [];
      for (const a of committedAnchors) {
        setCheck({ state: "running", step: `checking anchor ${dayLabel(a.day)} on CKB` });
        const mine = summarize(a.day, a.upTo, receipts.filter((r) => utcDay(r.settledAt) === a.day && r.settledAt <= a.upTo).map(toProto));
        const outs = await txOutputs(a.txHash!);
        const chain = outs?.map((o) => decodeAnchor(o.data)).find(Boolean) ?? null;
        if (!chain) anchors.push({ hash: a.txHash!, ok: false, why: outs ? "no receipt root in that transaction" : "not committed yet" });
        else if (chain.root !== mine.root || chain.count !== mine.count) anchors.push({ hash: a.txHash!, ok: false, why: `chain: ${chain.count} receipts, recomputed: ${mine.count}` });
        else anchors.push({ hash: a.txHash!, ok: true });
      }
      setCheck({ state: "done", receipts: { ok, total: receipts.length }, anchors });
    } catch (err) {
      setCheck({ state: "error", message: (err as Error).message });
    }
  }

  const anchorResult = (a: LiveAnchor) => (check.state === "done" ? check.anchors.find((x) => x.hash === a.txHash) : undefined);
  const governed = d ? d.sharers.filter((s) => s.rulebook) : [];

  return (
    <Page
      title="Receipts"
      description={<>Every per-MiB payment to a sharer, with the preimage that proves it was paid. Each day's receipts are hashed into a root anchored on CKB, and each sharer's own rules live in a CKB cell the gateway must obey. Check any of it yourself.</>}
    >
      <div className="grid gap-px overflow-hidden rounded-[var(--radius-panel)] border border-line bg-line sm:grid-cols-2 lg:grid-cols-5">
        <Stat label="Receipts" value={d ? d.totals.receipts.toLocaleString() : "…"} sub={d?.totals.awaitingPreimage ? `${d.totals.awaitingPreimage} awaiting preimage` : "each one a Fiber payment"} className="bg-surface p-5" />
        <Stat label="Paid to sharers" value={d ? `${ckb(d.totals.amount)} CKB` : "…"} sub={d ? `${ckb(d.totals.fees)} CKB in routing fees` : undefined} className="bg-surface p-5" />
        <Stat label="Sharers paid" value={d ? String(d.totals.sharers) : "…"} sub={d?.totals.last ? `last ${ago(d.totals.last)}` : undefined} className="bg-surface p-5" />
        <Stat label="Roots on CKB" value={d ? String(committedAnchors.length) : "…"} sub={d?.anchoring.enabled ? `anchored every ${d.anchoring.everyMinutes} min` : "anchoring off"} className="bg-surface p-5" />
        <Stat label="Streams under on-chain rules" value={d ? `${d.streams.underRulebook} / ${d.streams.streams}` : "…"} sub="kept to the sharer's rules" className="bg-surface p-5" />
      </div>

      <div className="mt-6 grid gap-6 lg:grid-cols-[minmax(0,1fr)_380px]">
        <Panel>
          <PanelHeader title="Check it yourself" description="Your browser downloads every receipt, hashes each preimage, rebuilds each day's Merkle root and compares it with the cell on CKB, read straight from a public CKB node." />
          <div className="flex flex-col gap-4 p-5 text-sm">
            <div className="flex flex-wrap items-center gap-3">
              <Button onClick={verifyHere} busy={check.state === "running"} disabled={!d || check.state === "running"}>
                <ShieldCheck size={16} weight="bold" /> Verify in this browser
              </Button>
              {check.state === "running" && <span className="text-ink-3">{check.step}…</span>}
              {check.state === "error" && <span className="text-danger">{check.message}</span>}
            </div>
            {check.state === "done" && (
              <ul className="flex flex-col gap-2">
                <Result ok={check.receipts.ok === check.receipts.total}>
                  {check.receipts.ok.toLocaleString()} of {check.receipts.total.toLocaleString()} preimages hash to their payment hash (sha256)
                </Result>
                <Result ok={check.anchors.every((a) => a.ok)}>
                  {check.anchors.filter((a) => a.ok).length} of {check.anchors.length} receipt roots on CKB match the receipts
                </Result>
              </ul>
            )}
            <p className="text-ink-3">
              The full check also proves every stream kept to its sharer's on-chain rules. Run it from the repository:
            </p>
            <pre className="overflow-x-auto rounded-[var(--radius-control)] bg-surface-2 px-3 py-2 font-mono text-xs text-ink">npm run verify -- --gateway {typeof window === "undefined" ? "" : window.location.origin}</pre>
          </div>
        </Panel>

        <Panel>
          <PanelHeader title="Sharers' rules on CKB" description="Written by each sharer under its own key. The operator cannot change them; the gateway refuses any stream that would break them." />
          <div className="flex flex-col divide-y divide-line">
            {!d ? <div className="p-5"><Skeleton className="h-16 w-full" /></div>
              : d.sharers.length === 0 ? <div className="p-5 text-sm text-ink-3">No sharers online right now.</div>
              : d.sharers.map((s) => (
                <div key={s.sharer} className="flex flex-col gap-1 p-4 text-sm">
                  <div className="flex items-center justify-between gap-2">
                    <span className="font-medium text-ink">{countryName(s.country)} · <span className="font-mono text-xs text-ink-3">{shortKey(s.sharer, 6, 4)}</span></span>
                    {s.rulebook ? <Badge tone="accent">rules on chain</Badge> : <Badge>no rules cell</Badge>}
                  </div>
                  {s.rulebook ? (
                    <div className="text-xs text-ink-2">
                      Cap {s.rulebook.rules.dailyCapMiB ? `${s.rulebook.rules.dailyCapMiB} MiB/day` : "none"} · {hoursLabel(s.rulebook.rules)} ·{" "}
                      {s.rulebook.rules.blockedCategories.length ? `refuses ${s.rulebook.rules.blockedCategories.map((c) => CATEGORY_LABELS[c] ?? c).join(", ")}` : "all uses allowed"} ·{" "}
                      {tx(s.rulebook.outPoint.split(":")[0]!, "cell")}
                    </div>
                  ) : (
                    <div className="text-xs text-ink-3">{s.client === "browser" ? "published by the extension once its channel is open" : "npm run sharer:rules publishes one"}</div>
                  )}
                </div>
              ))}
          </div>
          {governed.length > 0 && <p className="border-t border-line px-4 py-3 text-xs text-ink-3">{governed.length} of {d!.sharers.length} online sharers have published rules.</p>}
        </Panel>
      </div>

      <Panel className="mt-6">
        <PanelHeader title="Receipt roots on CKB" description="The Merkle root of each UTC day's receipts, in one operator cell updated with each anchor. Changing any published receipt would no longer match these roots." />
        {!d ? <div className="p-5"><Skeleton className="h-24 w-full" /></div>
          : d.anchors.length === 0 ? <Empty icon={<Cube size={28} />} title="No anchors yet">{d.anchoring.enabled ? `The first root is anchored within ${d.anchoring.everyMinutes} minutes of the first receipt.` : "Anchoring needs the operator wallet configured."}</Empty>
          : (
            <div className="overflow-x-auto">
              <table className="w-full text-left text-sm">
                <thead className="text-xs text-ink-3"><tr className="border-b border-line">{["Day (UTC)", "Receipts", "Total", "Root", "Transaction", "Status", ""].map((h) => <th key={h} className="px-4 py-2 font-medium">{h}</th>)}</tr></thead>
                <tbody>
                  {anchorsByDay.map((a) => {
                    const res = anchorResult(a);
                    return (
                      <tr key={`${a.day}-${a.createdAt}`} className="border-b border-line last:border-0">
                        <td className="px-4 py-2">{dayLabel(a.day)}<div className="text-xs text-ink-3">to {new Date(a.upTo).toISOString().slice(11, 16)}</div></td>
                        <td className="px-4 py-2 tabular-nums">{a.count.toLocaleString()}</td>
                        <td className="px-4 py-2 tabular-nums">{ckb(a.total)} CKB</td>
                        <td className="px-4 py-2 font-mono text-xs">{shortKey(a.root, 10, 6)}</td>
                        <td className="px-4 py-2">{a.txHash ? tx(a.txHash) : "-"}</td>
                        <td className="px-4 py-2"><Badge tone={a.status === "committed" ? "accent" : a.status === "failed" ? "danger" : "warn"}>{a.status}</Badge></td>
                        <td className="px-4 py-2">{res && (res.ok ? <CheckCircle size={18} weight="fill" className="text-accent" /> : <span className="text-xs text-danger" title={res.why}><XCircle size={18} weight="fill" className="inline" /> {res.why}</span>)}</td>
                      </tr>
                    );
                  })}
                </tbody>
              </table>
            </div>
          )}
      </Panel>

      <Panel className="mt-6">
        <PanelHeader title="Latest payments" description="Each row is one MiB paid gateway → hub → sharer over Fiber. The tick shows this browser checked sha256(preimage) = payment hash." />
        {!d ? <div className="p-5"><Skeleton className="h-40 w-full" /></div>
          : d.receipts.length === 0 ? <Empty icon={<Receipt size={28} />} title="No receipts yet">Payments appear here as sharers relay traffic.</Empty>
          : (
            <div className="overflow-x-auto">
              <table className="w-full text-left text-sm">
                <thead className="text-xs text-ink-3"><tr className="border-b border-line">{["When", "Sharer", "Amount", "Paid in", "Payment hash", "Preimage", ""].map((h) => <th key={h} className="px-4 py-2 font-medium">{h}</th>)}</tr></thead>
                <tbody>
                  {d.receipts.map((r) => {
                    const good = preimageMatches(r.preimage, r.paymentHash);
                    return (
                      <tr key={r.paymentHash} className="border-b border-line last:border-0">
                        <td className="whitespace-nowrap px-4 py-2 text-ink-2">{ago(r.settledAt)}</td>
                        <td className="px-4 py-2"><span className="font-mono text-xs">{shortKey(r.sharer, 6, 4)}</span>{r.country && <span className="ml-1 text-xs text-ink-3">{r.country}</span>}</td>
                        <td className="px-4 py-2 tabular-nums">{ckb(r.amount)} CKB</td>
                        <td className="px-4 py-2 tabular-nums text-ink-2">{r.latencyMs != null ? `${r.latencyMs} ms` : "-"}</td>
                        <td className="px-4 py-2 font-mono text-xs">{shortKey(r.paymentHash, 10, 6)}</td>
                        <td className="px-4 py-2 font-mono text-xs text-ink-2">{shortKey(r.preimage, 10, 6)}</td>
                        <td className="px-4 py-2">{good ? <CheckCircle size={18} weight="fill" className="text-accent" aria-label="preimage verified" /> : <Warning size={18} weight="fill" className="text-danger" aria-label="preimage does not match" />}</td>
                      </tr>
                    );
                  })}
                </tbody>
              </table>
            </div>
          )}
      </Panel>
    </Page>
  );
}

function Result({ ok, children }: { ok: boolean; children: React.ReactNode }) {
  return (
    <li className={cx("flex items-start gap-2", ok ? "text-ink" : "text-danger")}>
      {ok ? <CheckCircle size={18} weight="fill" className="mt-px shrink-0 text-accent" /> : <XCircle size={18} weight="fill" className="mt-px shrink-0" />}
      <span>{children}</span>
    </li>
  );
}
