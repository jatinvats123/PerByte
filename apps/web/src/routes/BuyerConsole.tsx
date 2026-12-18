import { useEffect, useState, type FormEvent } from "react";
import { Link } from "react-router";
import { QRCodeSVG } from "qrcode.react";
import { ArrowsClockwise, CheckCircle, Globe, Receipt, SignOut } from "@phosphor-icons/react";
import { ApiError, gateway, type Topup } from "../lib/api.ts";
import { useAsync, useNow, useStoredState } from "../lib/hooks.ts";
import { ago, bytes, ckb, clock, parseCkb } from "../lib/format.ts";
import { Page } from "../components/Layout.tsx";
import { Badge, Button, CopyField, Empty, Field, Input, Notice, Panel, PanelHeader, Skeleton, Stat } from "../components/ui.tsx";

const KEY = "perbyte.buyerKey";

function SignIn({ onKey }: { onKey: (k: string) => void }) {
  const [key, setKey] = useState("");
  const [error, setError] = useState<string | null>(null);
  const [busy, setBusy] = useState(false);
  const submit = async (e: FormEvent) => {
    e.preventDefault();
    setBusy(true);
    setError(null);
    try {
      await gateway.me(key.trim());
      onKey(key.trim());
    } catch (err) {
      setError(err instanceof ApiError ? err.message : "Could not sign in.");
    } finally {
      setBusy(false);
    }
  };
  return (
    <Page title="Buyer console" description="Sign in with the API key you received when your account was approved." width="narrow">
      <Panel>
        <form onSubmit={submit} className="flex flex-col gap-5 p-6 md:p-8">
          <Field label="API key" htmlFor="apikey" error={error} hint="Starts with pb_test_. It is kept in this browser only.">
            <Input id="apikey" className="font-mono" autoComplete="off" spellCheck={false} value={key} onChange={(e) => setKey(e.target.value)} aria-invalid={error ? true : undefined} />
          </Field>
          <div className="flex items-center justify-between gap-4">
            <Link to="/buyers/apply" className="text-sm text-ink-2 underline-offset-4 hover:underline">No key yet? Apply for access</Link>
            <Button type="submit" busy={busy} disabled={!key.trim()}>Sign in</Button>
          </div>
        </form>
      </Panel>
    </Page>
  );
}

function TopUp({ apiKey, onPaid }: { apiKey: string; onPaid: () => void }) {
  const [amount, setAmount] = useState("200");
  const [error, setError] = useState<string | null>(null);
  const [busy, setBusy] = useState(false);
  const [invoice, setInvoice] = useState<Topup | null>(null);
  const now = useNow(1000);

  useEffect(() => {
    if (!invoice || invoice.status !== "open") return;
    const t = setInterval(async () => {
      try {
        const fresh = await gateway.topup(apiKey, invoice.payment_hash);
        setInvoice(fresh);
        if (fresh.status === "paid") onPaid();
      } catch { /* keep polling */ }
    }, 1500);
    return () => clearInterval(t);
  }, [invoice, apiKey, onPaid]);

  const create = async (e: FormEvent) => {
    e.preventDefault();
    const shannons = parseCkb(amount);
    if (shannons === null || shannons < 100n * 100_000_000n) {
      setError("Enter at least 100 CKB.");
      return;
    }
    setBusy(true);
    setError(null);
    try {
      setInvoice(await gateway.createTopup(apiKey, shannons));
    } catch (err) {
      setError(err instanceof ApiError ? err.message : "Could not create an invoice.");
    } finally {
      setBusy(false);
    }
  };

  if (invoice) {
    const left = Math.max(0, invoice.expires_at - now);
    return (
      <div className="p-5">
        {invoice.status === "paid" ? (
          <div className="flex flex-col items-start gap-3">
            <CheckCircle size={32} className="text-accent" aria-hidden />
            <p className="font-medium">{ckb(invoice.amount)} CKB added to your balance.</p>
            <Button variant="secondary" onClick={() => setInvoice(null)}>New top-up</Button>
          </div>
        ) : invoice.status === "open" ? (
          <div className="grid gap-5 sm:grid-cols-[auto_1fr]">
            <div className="rounded-[var(--radius-control)] bg-white p-3">
              <QRCodeSVG value={invoice.invoice} size={148} level="M" />
            </div>
            <div className="flex min-w-0 flex-col gap-3">
              <p className="text-sm text-ink-2">
                Pay <span className="font-mono font-medium text-ink">{ckb(invoice.amount)} CKB</span> from any Fiber wallet. This page updates when it lands.
              </p>
              <CopyField id="invoice" label="Fiber invoice" value={invoice.invoice} />
              <p className="text-sm text-ink-3">Waiting for payment. Expires in {Math.ceil(left / 60000)} min.</p>
            </div>
          </div>
        ) : (
          <Notice tone="warn" title={`Invoice ${invoice.status}`} action={<Button variant="secondary" onClick={() => setInvoice(null)}>Start over</Button>} />
        )}
      </div>
    );
  }

  return (
    <form onSubmit={create} className="flex flex-col gap-4 p-5">
      <Field label="Amount in CKB" htmlFor="topup" error={error} hint="Minimum 100 CKB.">
        <Input id="topup" inputMode="decimal" className="font-mono" value={amount} onChange={(e) => setAmount(e.target.value)} aria-invalid={error ? true : undefined} />
      </Field>
      <div className="flex flex-wrap gap-2">
        {["100", "500", "2000"].map((v) => (
          <Button key={v} type="button" variant="secondary" onClick={() => setAmount(v)}>{v}</Button>
        ))}
        <Button type="submit" busy={busy} className="ml-auto">Create invoice</Button>
      </div>
    </form>
  );
}

export function BuyerConsole() {
  const [apiKey, setApiKey] = useStoredState(KEY);
  const me = useAsync(() => (apiKey ? gateway.me(apiKey) : Promise.resolve(null)), [apiKey], 5000);
  const streams = useAsync(() => (apiKey ? gateway.streams(apiKey) : Promise.resolve([])), [apiKey], 5000);
  const ledger = useAsync(() => (apiKey ? gateway.ledger(apiKey) : Promise.resolve([])), [apiKey], 10000);

  useEffect(() => {
    if (me.error instanceof ApiError && (me.error.status === 401 || me.error.status === 403)) setApiKey(null);
  }, [me.error, setApiKey]);

  if (!apiKey) return <SignIn onKey={setApiKey} />;
  const m = me.data;
  const mibLeft = m && BigInt(m.pricePerMiB) > 0n ? Number(BigInt(m.balance) / BigInt(m.pricePerMiB)) : 0;

  return (
    <Page
      title={m?.company ?? "Buyer console"}
      description={m ? `Pay as you go at ${ckb(m.pricePerMiB)} CKB per MiB.` : undefined}
      actions={<Button variant="ghost" onClick={() => setApiKey(null)}><SignOut size={16} /> Sign out</Button>}
    >
      {me.error && !m && <Notice tone="danger" title="Could not load your account">{me.error.message}</Notice>}

      <Panel className="mb-6 grid grid-cols-2 gap-6 p-6 md:grid-cols-4">
        {me.loading ? Array.from({ length: 4 }, (_, i) => <Skeleton key={i} className="h-14" />) : m && (
          <>
            <Stat label="Balance" value={`${ckb(m.balance)} CKB`} />
            <Stat label="Covers about" value={bytes(mibLeft * 1024 * 1024, 0)} />
            <Stat label="Moved in 24 h" value={bytes(m.last24h.bytes)} />
            <Stat label="Connections in 24 h" value={m.last24h.streams} />
          </>
        )}
      </Panel>

      {m && BigInt(m.balance) < BigInt(m.pricePerMiB) && (
        <div className="mb-6"><Notice tone="warn" title="Your balance is empty">New connections are refused with HTTP 402 until you top up.</Notice></div>
      )}

      <div className="grid gap-6 lg:grid-cols-[1fr_1.25fr]">
        <Panel>
          <PanelHeader title="Top up" description="Prepay with a Fiber invoice." />
          <TopUp apiKey={apiKey} onPaid={me.reload} />
        </Panel>

        <Panel>
          <PanelHeader title="Connect" description="Use these settings in any HTTPS proxy client." />
          <div className="flex flex-col gap-4 p-5">
            {m ? (
              <>
                <div className="grid gap-4 sm:grid-cols-2">
                  <CopyField id="proxy" label="Proxy" value={`${m.proxy.scheme}://${m.proxy.host}:${m.proxy.port}`} />
                  <CopyField id="user" label="Username" value="buyer" />
                </div>
                <CopyField id="key" label="Password (API key)" value={apiKey} secret />
                <p className="text-sm text-ink-3">To route through one country, use a username like <code className="font-mono text-ink-2">buyer-country-id</code>.</p>
                <RotateKey apiKey={apiKey} onRotated={setApiKey} />
              </>
            ) : <Skeleton className="h-40" />}
          </div>
        </Panel>
      </div>

      <div className="mt-6 grid gap-6 lg:grid-cols-[1.6fr_1fr]">
        <Panel>
          <PanelHeader title="Recent connections" action={<Button variant="ghost" onClick={streams.reload} aria-label="Refresh"><ArrowsClockwise size={16} /></Button>} />
          {streams.loading ? <div className="space-y-2 p-5">{Array.from({ length: 4 }, (_, i) => <Skeleton key={i} className="h-9" />)}</div>
            : (streams.data ?? []).length === 0 ? (
              <Empty icon={<Globe size={22} />} title="No connections yet">Point a client at the proxy above and requests to your approved domains will show up here.</Empty>
            ) : (
              <div className="overflow-x-auto">
                <table className="w-full text-sm">
                  <thead className="text-left text-ink-3">
                    <tr>
                      <th className="px-5 py-3 font-medium">Destination</th>
                      <th className="px-5 py-3 text-right font-medium">Sent</th>
                      <th className="px-5 py-3 text-right font-medium">Received</th>
                      <th className="px-5 py-3 font-medium">Opened</th>
                      <th className="px-5 py-3 font-medium">Result</th>
                    </tr>
                  </thead>
                  <tbody className="divide-y divide-line">
                    {streams.data!.map((s) => (
                      <tr key={s.id}>
                        <td className="px-5 py-3 font-mono">{s.host}</td>
                        <td className="tabular whitespace-nowrap px-5 py-3 text-right font-mono">{bytes(s.bytes_up)}</td>
                        <td className="tabular whitespace-nowrap px-5 py-3 text-right font-mono">{bytes(s.bytes_down)}</td>
                        <td className="whitespace-nowrap px-5 py-3 text-ink-2">{clock(s.opened_at)}</td>
                        <td className="px-5 py-3">{s.closed_at ? <span className="text-ink-2">{s.close_reason ?? "closed"}</span> : <Badge tone="accent">open</Badge>}</td>
                      </tr>
                    ))}
                  </tbody>
                </table>
              </div>
            )}
        </Panel>

        <div className="flex flex-col gap-6">
          <Panel>
            <PanelHeader title="Approved domains" />
            <div className="flex flex-wrap gap-2 p-5">
              {m?.allowlist.approved.map((p) => <Badge key={p}><span className="font-mono">{p}</span></Badge>)}
              {m?.allowlist.pending.map((p) => <Badge key={p} tone="warn"><span className="font-mono">{p}</span>&nbsp;pending</Badge>)}
              {m && m.allowlist.approved.length + m.allowlist.pending.length === 0 && <p className="text-sm text-ink-3">None yet.</p>}
            </div>
          </Panel>
          <Panel>
            <PanelHeader title="Balance history" />
            {(ledger.data ?? []).length === 0 ? (
              <Empty icon={<Receipt size={22} />} title="Nothing yet">Top-ups and usage appear here.</Empty>
            ) : (
              <ul className="max-h-80 divide-y divide-line overflow-y-auto">
                {ledger.data!.slice(0, 30).map((l, i) => (
                  <li key={i} className="flex items-center justify-between gap-4 px-5 py-3 text-sm">
                    <div>
                      <p className="font-medium">{l.kind === "topup" ? "Top-up" : l.kind === "usage" ? `Usage, ${bytes(l.bytes)}` : "Adjustment"}</p>
                      <p className="text-ink-3">{ago(l.created_at)}</p>
                    </div>
                    <span className={`tabular font-mono ${BigInt(l.amount) >= 0n ? "text-accent" : "text-ink-2"}`}>
                      {BigInt(l.amount) >= 0n ? "+" : ""}{ckb(l.amount, 6)}
                    </span>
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

/** Replace a leaked or lost key. Two steps, because every client using the old key stops connecting. */
function RotateKey({ apiKey, onRotated }: { apiKey: string; onRotated: (key: string) => void }) {
  const [confirming, setConfirming] = useState(false);
  const [busy, setBusy] = useState(false);
  const [error, setError] = useState<string | null>(null);
  const [done, setDone] = useState(false);

  async function rotate() {
    setBusy(true);
    setError(null);
    try {
      const { apiKey: next } = await gateway.rotateKey(apiKey);
      onRotated(next);
      setConfirming(false);
      setDone(true);
    } catch (err) {
      setError(err instanceof ApiError ? err.message : "Could not replace the key. Try again.");
    } finally {
      setBusy(false);
    }
  }

  if (done) return <Notice tone="accent" title="New key issued">The old key no longer works. Copy the new one above into your clients; connections already open keep running.</Notice>;
  if (!confirming) {
    return <Button variant="ghost" className="self-start" onClick={() => setConfirming(true)}>Replace API key</Button>;
  }
  return (
    <Notice
      tone="warn"
      title="Replace this API key?"
      action={
        <div className="flex gap-2">
          <Button variant="secondary" onClick={() => setConfirming(false)} disabled={busy}>Cancel</Button>
          <Button onClick={rotate} busy={busy}>Replace key</Button>
        </div>
      }
    >
      Clients using the current key stop connecting until you give them the new one.
      {error && <span className="mt-1 block text-danger">{error}</span>}
    </Notice>
  );
}
