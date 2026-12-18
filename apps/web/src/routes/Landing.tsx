import { useEffect, useState } from "react";
import { Link } from "react-router";
import { motion, useReducedMotion } from "motion/react";
import { ArrowRight } from "@phosphor-icons/react";
import { gateway } from "../lib/api.ts";
import { useAsync, useNow } from "../lib/hooks.ts";
import { ago, bytes, ckb, countryName } from "../lib/format.ts";
import { Skeleton, buttonClass, cx } from "../components/ui.tsx";
import { Reveal } from "../components/Reveal.tsx";

/** Live readout from the gateway: the hero's visual is the network itself. */
function Readout() {
  const net = useAsync(() => gateway.network(), [], 5000);
  const health = useAsync(() => gateway.health(), [], 10000);
  const now = useNow(30_000);
  const pilot = useAsync(() => gateway.pilot(), [], 30_000);
  const countries = Object.entries(net.data?.byCountry ?? {}).sort((a, b) => b[1] - a[1]);
  const terms = health.data?.terms;
  const nodeOk = health.data?.fiber.ok;
  const p = pilot.data?.network;
  const passed = pilot.data?.hypotheses.filter((h) => h.status === "pass").length;
  const judged = pilot.data?.hypotheses.length ?? 0;
  const status = health.loading ? "Checking the gateway" : nodeOk ? "Live from the gateway" : health.data ? "Gateway up, Fiber node offline" : "Gateway offline";

  return (
    <div className="border-t-2 border-ink">
      <div className="flex items-baseline justify-between gap-4 py-3 text-sm">
        <p className="font-semibold">Network now</p>
        <p className={cx("flex items-center gap-2", nodeOk ? "text-accent" : "text-ink-3")}>
          {nodeOk && <span className="size-2 rounded-[1px] bg-accent-fill" aria-hidden />}
          {status}
        </p>
      </div>

      <div className="grid grid-cols-2 border-t border-line">
        <div className="py-5 pr-5">
          <p className="text-sm text-ink-3">Sharers online</p>
          {net.loading ? <Skeleton className="mt-2 h-12 w-16" /> : (
            <p className="tabular mt-1 font-mono text-5xl font-medium leading-none tracking-tight">{net.data ? net.data.sharersOnline : "-"}</p>
          )}
        </div>
        <div className="border-l border-line py-5 pl-5">
          <p className="text-sm text-ink-3">A sharer earns, per MiB</p>
          {net.loading ? <Skeleton className="mt-2 h-12 w-28" /> : (
            <p className="tabular mt-1 font-mono text-5xl font-medium leading-none tracking-tight">
              {net.data ? ckb(net.data.pricing.sharerPerMiB) : "-"}
              <span className="ml-2 font-sans text-base font-normal tracking-normal text-ink-3">CKB</span>
            </p>
          )}
        </div>
      </div>

      <div className="border-t border-line py-4 text-sm">
        <span className="text-ink-3">Sharing from </span>
        {net.loading ? <Skeleton className="inline-block h-4 w-40 align-middle" /> : !net.data ? (
          <span className="text-ink-2">unknown: the gateway did not answer.</span>
        ) : countries.length === 0 ? (
          <span className="text-ink-2">{net.data?.lastSeenAt ? `nowhere right now. Last sharer seen ${ago(net.data.lastSeenAt, now)}.` : "nowhere at this moment."}</span>
        ) : (
          <span className="text-ink">
            {countries.map(([code, n], i) => (
              <span key={code}>
                {i > 0 && ", "}
                {countryName(code)} <span className="tabular font-mono text-ink-3">{n}</span>
              </span>
            ))}
          </span>
        )}
      </div>

      <dl className="grid grid-cols-3 border-y border-line text-sm">
        {[
          { k: "Paid every", v: terms ? bytes(terms.tickBytes, 0) : null },
          { k: "Most unpaid", v: terms ? bytes(terms.tickBytes * terms.creditTicks, 0) : null },
          { k: "Cut-off after", v: terms ? `${terms.cutoffMs / 1000} s` : null },
        ].map((x, i) => (
          <div key={x.k} className={cx("py-4", i > 0 && "border-l border-line pl-4")}>
            <dt className="text-ink-3">{x.k}</dt>
            <dd className="tabular mt-1 font-mono text-base font-medium">{x.v ?? <Skeleton className="h-5 w-12" />}</dd>
          </div>
        ))}
      </dl>

      {p && (
        <Link to="/network" className="group flex items-center justify-between gap-4 py-3 text-sm text-ink-2 transition-colors hover:text-ink">
          <span>
            Pilot so far: {p.sharersEver} {p.sharersEver === 1 ? "sharer" : "sharers"} in {p.countriesEver} {p.countriesEver === 1 ? "country" : "countries"},{" "}
            <span className="tabular font-mono">{p.paymentsWeek.toLocaleString()}</span> payments this week
            {passed !== undefined && judged > 0 && <>, {passed} of {judged} hypotheses passing</>}
          </span>
          <ArrowRight size={16} className="shrink-0 transition-transform group-hover:translate-x-0.5" aria-hidden />
        </Link>
      )}
    </div>
  );
}

const CELLS = 48;

/**
 * The payment rule drawn out: each cell is one megabyte. Bytes run at most `credit`
 * cells ahead of payment; the next cell only opens once the oldest unpaid one settles.
 */
function Meter() {
  const reduce = useReducedMotion();
  const net = useAsync(() => gateway.network(), [], 60_000);
  const health = useAsync(() => gateway.health(), [], 60_000);
  const credit = Math.max(1, Math.min(4, health.data?.terms.creditTicks ?? 2));
  const [tick, setTick] = useState(0);

  useEffect(() => {
    if (reduce) return;
    const id = setInterval(() => setTick((s) => (s >= CELLS + 10 ? 0 : s + 1)), 200);
    return () => clearInterval(id);
  }, [reduce]);

  // Reduced motion (which may only be known after the first render) shows one still frame.
  const step = reduce ? 31 : tick;
  const paid = Math.min(step, CELLS);
  const moved = Math.min(paid + credit, CELLS);
  const price = net.data?.pricing.sharerPerMiB;
  const earned = price ? ckb(BigInt(price) * BigInt(paid)) : null;

  return (
    <figure className="mx-auto max-w-7xl px-4 py-14 md:px-8 md:py-20">
      <div className="grid grid-cols-[repeat(24,minmax(0,1fr))] gap-1 md:grid-cols-[repeat(48,minmax(0,1fr))]" aria-hidden>
        {Array.from({ length: CELLS }, (_, i) => (
          <span
            key={i}
            className={cx(
              "h-9 rounded-[1px] border transition-colors duration-200 md:h-12",
              i < paid ? "border-accent-fill bg-accent-fill" : i < moved ? "border-ink bg-transparent" : "border-line bg-transparent",
            )}
          />
        ))}
      </div>
      <div className="mt-6 flex flex-col gap-6 md:flex-row md:items-start md:justify-between">
        <figcaption className="max-w-[56ch] leading-relaxed text-ink-2">
          Each cell is one megabyte. Filled is paid. Outlined is moving but not yet paid, and there are never more than {credit} of those.
          If a payment fails to land, the next megabyte does not move.
        </figcaption>
        <dl className="tabular flex shrink-0 gap-8 font-mono text-sm">
          <div><dt className="font-sans text-ink-3">Moved</dt><dd className="mt-1 text-xl text-ink">{moved} MiB</dd></div>
          <div><dt className="font-sans text-ink-3">Paid</dt><dd className="mt-1 text-xl text-accent">{paid} MiB</dd></div>
          {earned && <div><dt className="font-sans text-ink-3">Sharer earned</dt><dd className="mt-1 text-xl text-ink">{earned} CKB</dd></div>}
        </dl>
      </div>
    </figure>
  );
}

function PayLine() {
  const pilot = useAsync(() => gateway.pilot(), [], 60_000);
  const p50 = pilot.data?.network.p50Ms24h;
  return <>{p50 != null ? `median ${p50} ms today` : "under a second"}</>;
}

const flow = [
  { verb: "Relay", when: "per connection", body: "A vetted business opens an HTTPS connection. Your agent carries the encrypted bytes and counts every one." },
  { verb: "Invoice", when: "before each MiB", body: "Your own Fiber node issues an invoice for the next megabyte. There is no account and no payout threshold." },
  { verb: "Pay", when: <PayLine />, body: "The gateway pays the invoice over a Fiber payment channel, straight to your node." },
  { verb: "Verify", when: "within seconds", body: "Your agent checks its own node. If a payment does not land, traffic pauses, then stops." },
];

const controls = [
  { t: "See every site served through you", b: "The agent logs each destination, how many bytes moved and what it earned. Content stays encrypted end to end, so nobody reads it, us included." },
  { t: "Set caps and hours", b: "A daily limit and the hours you share. Turn it off whenever you like." },
  { t: "Your home network stays private", b: "The agent resolves every destination itself and refuses routers, local devices and private addresses, even behind a disguised domain." },
  { t: "Only reviewed businesses, only listed sites", b: "Buyers pass a review, state their use case and get a fixed list of domains. Anything else is refused at the gateway." },
];

/** Example rows, shaped like the sharer app's own log. */
const exampleLog = [
  { site: "example.com", purpose: "Market research", size: "577 B", earned: "0.01" },
  { site: "speed.cloudflare.com", purpose: "Ad verification", size: "5.0 MiB", earned: "0.05" },
  { site: "www.wikipedia.org", purpose: "Price monitoring", size: "1.2 MiB", earned: "0.02" },
  { site: "httpbin.org", purpose: "Market research", size: "18 KiB", earned: "0.01" },
];

export function Landing() {
  const reduce = useReducedMotion();
  useEffect(() => {
    document.title = "PerByte Share | Get paid per megabyte for spare internet";
  }, []);

  return (
    <>
      <section className="mx-auto grid max-w-7xl gap-12 px-4 pb-14 pt-12 md:px-8 lg:grid-cols-[7fr_5fr] lg:gap-16 lg:pb-20 lg:pt-20">
        <motion.div
          initial={reduce ? false : { opacity: 0, y: 12 }}
          animate={{ opacity: 1, y: 0 }}
          transition={{ duration: 0.6, ease: [0.16, 1, 0.3, 1] }}
          className="flex flex-col justify-between gap-10"
        >
          <div>
            <h1 className="max-w-[13ch] text-5xl leading-[0.95] tracking-[-0.03em] [font-stretch:80%] md:text-6xl lg:text-[76px]">
              Your spare internet, paid by the megabyte.
            </h1>
            <p className="mt-6 max-w-[44ch] text-lg leading-relaxed text-ink-2">
              Share unused home bandwidth with vetted businesses. Each megabyte is paid the moment it moves, over Fiber Network.
            </p>
          </div>
          <div className="flex flex-wrap gap-3">
            <Link to="/share" className={buttonClass("primary", "h-11 px-5 text-[15px]")}>
              Start sharing <ArrowRight size={16} weight="bold" />
            </Link>
            <Link to="/buyers" className={buttonClass("secondary", "h-11 px-5 text-[15px]")}>
              Buy bandwidth
            </Link>
          </div>
        </motion.div>
        <motion.div
          initial={reduce ? false : { opacity: 0, y: 16 }}
          animate={{ opacity: 1, y: 0 }}
          transition={{ duration: 0.7, delay: 0.1, ease: [0.16, 1, 0.3, 1] }}
          className="self-end"
        >
          <Readout />
        </motion.div>
      </section>

      <section className="border-y border-line bg-surface" aria-label="How payment works, one megabyte at a time">
        <Meter />
      </section>

      <section className="mx-auto grid max-w-7xl gap-10 px-4 py-16 md:px-8 md:py-24 lg:grid-cols-[5fr_7fr] lg:gap-16">
        <Reveal>
          <h2 className="max-w-[14ch] text-4xl leading-[1.02] md:text-5xl lg:sticky lg:top-24">How one megabyte gets paid</h2>
        </Reveal>
        <ol>
          {flow.map((s, i) => (
            <Reveal key={s.verb} delay={i * 0.05}>
              <li className="grid gap-2 border-t border-line py-6 sm:grid-cols-[9rem_1fr] sm:gap-6">
                <div>
                  <h3 className="text-xl">{s.verb}</h3>
                  <p className="tabular mt-1 font-mono text-xs text-ink-3">{s.when}</p>
                </div>
                <p className="max-w-[52ch] leading-relaxed text-ink-2">{s.body}</p>
              </li>
            </Reveal>
          ))}
        </ol>
      </section>

      <section className="border-t border-line">
        <div className="mx-auto max-w-7xl px-4 py-16 md:px-8 md:py-24">
          <Reveal>
            <h2 className="max-w-[20ch] text-4xl leading-[1.02] md:text-5xl">You decide what your connection is used for</h2>
          </Reveal>
          <div className="mt-12 grid gap-12 lg:grid-cols-[5fr_7fr] lg:gap-16">
            <div className="grid gap-8 sm:grid-cols-2 lg:grid-cols-1">
              {controls.map((c, i) => (
                <Reveal key={c.t} delay={i * 0.05}>
                  <h3 className="text-lg">{c.t}</h3>
                  <p className="mt-1.5 max-w-[48ch] leading-relaxed text-ink-2">{c.b}</p>
                </Reveal>
              ))}
            </div>
            <Reveal delay={0.08}>
              <figure className="rounded-[var(--radius-panel)] border border-line bg-surface">
                <div className="flex items-baseline justify-between gap-4 border-b border-line px-5 py-3.5">
                  <p className="font-bold [font-stretch:92%]">Sites served through you</p>
                  <p className="text-sm text-ink-3">From the sharer app</p>
                </div>
                <div className="overflow-x-auto">
                  <table className="w-full min-w-[30rem] text-sm">
                    <thead>
                      <tr className="text-left text-ink-3">
                        <th className="px-5 py-2.5 font-normal">Site</th>
                        <th className="px-3 py-2.5 font-normal">Purpose</th>
                        <th className="px-3 py-2.5 text-right font-normal">Size</th>
                        <th className="px-5 py-2.5 text-right font-normal">Earned</th>
                      </tr>
                    </thead>
                    <tbody>
                      {exampleLog.map((r) => (
                        <tr key={r.site} className="border-t border-line">
                          <td className="whitespace-nowrap px-5 py-3 font-mono">{r.site}</td>
                          <td className="px-3 py-3 text-ink-2">{r.purpose}</td>
                          <td className="tabular whitespace-nowrap px-3 py-3 text-right font-mono">{r.size}</td>
                          <td className="tabular whitespace-nowrap px-5 py-3 text-right font-mono text-accent">{r.earned} CKB</td>
                        </tr>
                      ))}
                    </tbody>
                  </table>
                </div>
                <figcaption className="border-t border-line px-5 py-3 text-sm text-ink-3">Example rows. The real log lists names and sizes only, never content.</figcaption>
              </figure>
            </Reveal>
          </div>
        </div>
      </section>

      <section className="border-t border-line bg-surface">
        <div className="mx-auto max-w-7xl px-4 py-16 md:px-8 md:py-24">
          <Reveal>
            <h2 className="text-4xl leading-[1.02] md:text-5xl">Measured on Fiber testnet</h2>
            <p className="mt-4 max-w-[56ch] leading-relaxed text-ink-2">
              One run of this build in December 2026: a 20 MB download through one sharer, paid one megabyte at a time.
            </p>
          </Reveal>
          <Reveal delay={0.06}>
            <dl className="mt-12 grid grid-cols-2 border-t-2 border-ink md:grid-cols-4">
              {[
                { v: "272", u: "ms", k: "Median payment time" },
                { v: "349", u: "ms", k: "95th percentile" },
                { v: "21/21", u: "", k: "Payments settled" },
                { v: "9.4", u: "MB/s", k: "Throughput while paying" },
              ].map((m, i) => (
                <div key={m.k} className={cx("flex flex-col-reverse border-line py-6", i % 2 === 1 && "border-l pl-5", i >= 2 && "border-t md:border-t-0", i === 2 && "md:border-l md:pl-5")}>
                  <dt className="mt-2 text-sm text-ink-3">{m.k}</dt>
                  <dd className="tabular font-mono text-4xl font-medium tracking-tight md:text-5xl">
                    {m.v}{m.u && <span className="ml-1.5 font-sans text-lg font-normal tracking-normal text-ink-3">{m.u}</span>}
                  </dd>
                </div>
              ))}
            </dl>
          </Reveal>
        </div>
      </section>

      <section className="border-t border-line">
        <div className="mx-auto flex max-w-7xl flex-col items-start justify-between gap-8 px-4 py-16 md:flex-row md:items-end md:px-8 md:py-20">
          <Reveal>
            <h2 className="max-w-[18ch] text-4xl leading-[1.02] md:text-5xl">Run the agent, open a channel, earn.</h2>
            <p className="mt-4 max-w-[52ch] leading-relaxed text-ink-2">The sharer app runs on your computer next to your own Fiber node. Earnings land in your channel, not in our database.</p>
          </Reveal>
          <Link to="/share" className={buttonClass("primary", "h-11 shrink-0 px-5 text-[15px]")}>
            Start sharing <ArrowRight size={16} weight="bold" />
          </Link>
        </div>
      </section>
    </>
  );
}
