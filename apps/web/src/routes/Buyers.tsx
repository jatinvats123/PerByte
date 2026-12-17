import { Link } from "react-router";
import { ArrowRight, CheckCircle, XCircle } from "@phosphor-icons/react";
import { gateway } from "../lib/api.ts";
import { useAsync } from "../lib/hooks.ts";
import { ckb } from "../lib/format.ts";
import { Page } from "../components/Layout.tsx";
import { Panel, Skeleton } from "../components/ui.tsx";
import { Reveal } from "../components/Reveal.tsx";

const accepted = [
  { t: "Ad verification", d: "Check that your campaigns render correctly and are not hijacked, as real viewers in a market see them." },
  { t: "Price monitoring", d: "See the prices and availability your own customers see in each country." },
  { t: "App and site QA", d: "Test localisation, geo rules and performance from real residential networks." },
  { t: "Market and SEO research", d: "Read public search results and listings as they appear locally." },
];

const refused = [
  "Logging in to accounts that are not yours",
  "Ticket, sneaker or inventory scalping bots",
  "Spam, fake engagement or click fraud",
  "Scraping personal data",
];

/** Proxy URL with credentials, from the gateway's advertised address (placeholder until loaded). */
function proxyUrl(userinfo: string, p: { scheme: string; host: string; port: number } | undefined) {
  return p ? `${p.scheme}://${userinfo}@${p.host}:${p.port}` : `https://${userinfo}@proxy.perbyte.example:8890`;
}

export function Buyers() {
  const net = useAsync(() => gateway.network(), []);
  return (
    <Page
      title="Residential bandwidth, billed per megabyte"
      description="Prepay in CKB over Fiber, connect through a standard HTTPS proxy, and pay only for the bytes you move. No monthly plan."
      actions={
        <Link to="/buyers/apply" className="inline-flex h-10 items-center gap-2 rounded-[var(--radius-control)] bg-accent px-4 text-sm font-medium text-accent-ink hover:bg-accent-hover">
          Apply for access <ArrowRight size={16} weight="bold" />
        </Link>
      }
    >
      <div className="grid gap-6 lg:grid-cols-[1.3fr_1fr]">
        <Reveal>
          <Panel className="h-full p-6 md:p-8">
            <h2 className="text-lg font-semibold tracking-tight">Connect in one line</h2>
            <p className="mt-1 text-ink-2">Any client that supports an HTTPS proxy works. Add a country to the username to route through sharers there.</p>
            <pre className="mt-5 overflow-x-auto rounded-[var(--radius-control)] bg-surface-2 p-4 font-mono text-[13px] leading-relaxed text-ink">
{`curl -x ${proxyUrl("buyer-country-ng:$PERBYTE_KEY", net.data?.proxy)} \\
     https://www.example.com/`}
            </pre>
            <p className="mt-4 text-sm text-ink-3">
              Only HTTPS is relayed, so sharers and the gateway see the destination name and byte counts, never page content.
            </p>
          </Panel>
        </Reveal>
        <Reveal delay={0.06}>
          <Panel className="flex h-full flex-col justify-between p-6 md:p-8">
            <div>
              <h2 className="text-lg font-semibold tracking-tight">Price</h2>
              {net.loading ? <Skeleton className="mt-3 h-10 w-40" /> : (
                <p className="tabular mt-2 font-mono text-4xl font-medium tracking-tight">
                  {net.data ? ckb(net.data.pricing.buyerPerMiB) : "-"}
                  <span className="ml-2 font-sans text-base font-normal text-ink-3">CKB per MiB</span>
                </p>
              )}
              <p className="mt-3 text-ink-2">
                Of that, {net.data ? ckb(net.data.pricing.sharerPerMiB) : "..."} CKB goes straight to the sharer who carried the traffic, paid per megabyte as it moves.
              </p>
            </div>
            <p className="mt-6 text-sm text-ink-3">Top up from any Fiber wallet. Unused balance stays on your account.</p>
          </Panel>
        </Reveal>
      </div>

      <div className="mt-16 grid gap-12 lg:grid-cols-[1.3fr_1fr]">
        <Reveal>
          <h2 className="text-2xl font-semibold tracking-tight">What we accept</h2>
          <div className="mt-6 grid gap-x-8 gap-y-7 sm:grid-cols-2">
            {accepted.map((a) => (
              <div key={a.t} className="flex gap-3">
                <CheckCircle size={22} weight="duotone" className="mt-0.5 shrink-0 text-accent" aria-hidden />
                <div>
                  <h3 className="font-medium">{a.t}</h3>
                  <p className="mt-1 text-sm leading-relaxed text-ink-2">{a.d}</p>
                </div>
              </div>
            ))}
          </div>
        </Reveal>
        <Reveal delay={0.06}>
          <div className="rounded-[var(--radius-panel)] bg-surface-2 p-6 md:p-8">
            <h2 className="text-lg font-semibold tracking-tight">What we refuse</h2>
            <ul className="mt-5 space-y-3">
              {refused.map((r) => (
                <li key={r} className="flex items-start gap-3 text-ink-2">
                  <XCircle size={20} weight="duotone" className="mt-0.5 shrink-0 text-danger" aria-hidden />{r}
                </li>
              ))}
            </ul>
            <p className="mt-6 text-sm text-ink-3">Every applicant is reviewed by a person, and each account can only reach the domains approved for it.</p>
          </div>
        </Reveal>
      </div>
    </Page>
  );
}
