import { useEffect } from "react";
import { Link } from "react-router";
import { motion, useReducedMotion } from "motion/react";
import { ArrowRight, Broadcast, Eye, HandCoins, Lightning, LockKey, Prohibit, ShieldCheck, Timer } from "@phosphor-icons/react";
import { gateway } from "../lib/api.ts";
import { useAsync, useNow } from "../lib/hooks.ts";
import { ago, bytes, ckb, countryName } from "../lib/format.ts";
import { Skeleton, cx } from "../components/ui.tsx";
import { Reveal } from "../components/Reveal.tsx";

function LiveNetwork() {
  const net = useAsync(() => gateway.network(), [], 5000);
  const health = useAsync(() => gateway.health(), [], 10000);
  const now = useNow(30_000);
  const reduce = useReducedMotion();
  const countries = Object.entries(net.data?.byCountry ?? {}).sort((a, b) => b[1] - a[1]);
  const terms = health.data?.terms;
  const nodeOk = health.data?.fiber.ok;

  return (
    <div className="rounded-[var(--radius-panel)] border border-line bg-surface shadow-[var(--shadow-panel)]">
      <div className="flex items-center justify-between border-b border-line px-5 py-4">
        <p className="text-[15px] font-semibold tracking-tight">Network right now</p>
        <span className="flex items-center gap-2 text-sm text-ink-3">
          {nodeOk && (
            <motion.span
              className="size-2 rounded-full bg-accent"
              animate={reduce ? undefined : { opacity: [1, 0.35, 1] }}
              transition={{ duration: 2, repeat: Infinity, ease: "easeInOut" }}
              aria-hidden
            />
          )}
          {health.loading ? "Checking" : nodeOk ? "Live from the gateway" : "Gateway offline"}
        </span>
      </div>

      <div className="grid grid-cols-2 gap-px bg-line">
        <div className="bg-surface p-5">
          <p className="text-sm text-ink-3">Sharers online</p>
          {net.loading ? <Skeleton className="mt-2 h-8 w-16" /> : (
            <p className="tabular mt-1 font-mono text-3xl font-medium">{net.data?.sharersOnline ?? 0}</p>
          )}
        </div>
        <div className="bg-surface p-5">
          <p className="text-sm text-ink-3">Sharers earn</p>
          {net.loading ? <Skeleton className="mt-2 h-8 w-28" /> : (
            <p className="tabular mt-1 font-mono text-3xl font-medium">
              {net.data ? ckb(net.data.pricing.sharerPerMiB) : "-"}
              <span className="ml-1.5 font-sans text-base font-normal text-ink-3">CKB / MiB</span>
            </p>
          )}
        </div>
      </div>

      <div className="border-t border-line px-5 py-4">
        <p className="mb-3 text-sm text-ink-3">Where they are</p>
        {net.loading ? <Skeleton className="h-6 w-2/3" /> : countries.length === 0 ? (
          <p className="text-sm text-ink-2">
            {net.data?.lastSeenAt ? `Last sharer seen ${ago(net.data.lastSeenAt, now)}.` : "No one is sharing at this moment."}
          </p>
        ) : (
          <ul className="flex flex-wrap gap-2">
            {countries.map(([code, n]) => (
              <li key={code} className="flex h-8 items-center gap-2 rounded-[var(--radius-control)] bg-surface-2 px-3 text-sm">
                {countryName(code)}<span className="tabular font-mono text-ink-3">{n}</span>
              </li>
            ))}
          </ul>
        )}
      </div>

      <dl className="grid grid-cols-3 border-t border-line text-sm">
        {[
          { k: "Paid every", v: terms ? bytes(terms.tickBytes, 0) : null },
          { k: "Max unpaid", v: terms ? bytes(terms.tickBytes * terms.creditTicks, 0) : null },
          { k: "Cut-off", v: terms ? `${terms.cutoffMs / 1000} s` : null },
        ].map((x, i) => (
          <div key={x.k} className={cx("px-5 py-4", i > 0 && "border-l border-line")}>
            <dt className="text-ink-3">{x.k}</dt>
            <dd className="tabular mt-1 font-mono font-medium">{x.v ?? <Skeleton className="h-5 w-12" />}</dd>
          </div>
        ))}
      </dl>
    </div>
  );
}

/** The pilot in one line, live: replaces the numbers a landing page would otherwise hard-code. */
function PilotStrip() {
  const pilot = useAsync(() => gateway.pilot(), [], 30_000);
  const n = pilot.data?.network;
  const passed = pilot.data?.hypotheses.filter((h) => h.status === "pass").length;
  if (!n) return null;
  const parts = [
    `${n.sharersEver} ${n.sharersEver === 1 ? "sharer" : "sharers"}`,
    `${n.countriesEver} ${n.countriesEver === 1 ? "country" : "countries"}`,
    `${n.paymentsWeek.toLocaleString()} Fiber payments this week`,
    n.p50Ms24h !== null ? `median ${n.p50Ms24h} ms` : null,
    `${n.manualChannelActions} manual channel opens`,
  ].filter(Boolean);
  return (
    <Link to="/network" className="mt-8 inline-flex flex-wrap items-center gap-x-2 gap-y-1 text-sm text-ink-3 transition-colors hover:text-ink">
      <span className="tabular font-mono">{parts.join(" · ")}</span>
      <span className="inline-flex items-center gap-1 text-accent">{passed !== undefined ? `${passed}/4 pilot hypotheses passing` : "Pilot"} <ArrowRight size={14} /></span>
    </Link>
  );
}

function PayStep() {
  const pilot = useAsync(() => gateway.pilot(), [], 60_000);
  const p50 = pilot.data?.network.p50Ms24h;
  return <>The gateway pays over a Fiber payment channel. {p50 != null ? `On testnet the median payment today settled in ${p50} ms.` : "On testnet a payment settles in well under a second."}</>;
}

const flow = [
  { icon: Broadcast, title: "Relay", body: "A vetted business opens an HTTPS connection. Your agent carries the encrypted bytes and counts every one." },
  { icon: HandCoins, title: "Invoice", body: "Before each megabyte, your own Fiber node issues an invoice for it. No account, no payout threshold." },
  { icon: Lightning, title: "Pay", body: <PayStep /> },
  { icon: ShieldCheck, title: "Verify", body: "Your agent checks its own node. If a payment does not land, traffic pauses, then stops within seconds." },
];

export function Landing() {
  const reduce = useReducedMotion();
  useEffect(() => {
    document.title = "PerByte Share | Get paid per megabyte for spare internet";
  }, []);

  return (
    <>
      {/* Hero: asymmetric split, live data on the right */}
      <section className="mx-auto grid max-w-7xl items-center gap-12 px-4 pb-16 pt-12 md:px-8 lg:grid-cols-[1.15fr_1fr] lg:pb-24 lg:pt-20">
        <motion.div
          initial={reduce ? false : { opacity: 0, y: 16 }}
          animate={{ opacity: 1, y: 0 }}
          transition={{ duration: 0.7, ease: [0.16, 1, 0.3, 1] }}
        >
          <h1 className="max-w-[16ch] text-4xl font-semibold leading-[1.05] tracking-tighter md:text-5xl lg:text-6xl">
            Your spare internet, paid by the megabyte.
          </h1>
          <p className="mt-6 max-w-[46ch] text-lg leading-relaxed text-ink-2">
            Share unused home bandwidth with vetted businesses. Every megabyte is paid the moment it moves, over Fiber Network.
          </p>
          <div className="mt-8 flex flex-wrap gap-3">
            <Link to="/share" className="inline-flex h-11 items-center gap-2 rounded-[var(--radius-control)] bg-accent px-5 font-medium text-accent-ink transition-colors hover:bg-accent-hover active:translate-y-px">
              Start sharing <ArrowRight size={16} weight="bold" />
            </Link>
            <Link to="/buyers" className="inline-flex h-11 items-center rounded-[var(--radius-control)] border border-line-strong bg-surface px-5 font-medium text-ink transition-colors hover:border-ink-3 active:translate-y-px">
              Buy bandwidth
            </Link>
          </div>
          <PilotStrip />
        </motion.div>
        <motion.div
          initial={reduce ? false : { opacity: 0, y: 24 }}
          animate={{ opacity: 1, y: 0 }}
          transition={{ duration: 0.8, delay: 0.12, ease: [0.16, 1, 0.3, 1] }}
        >
          <LiveNetwork />
        </motion.div>
      </section>

      {/* How one megabyte gets paid: horizontal sequence */}
      <section className="border-y border-line bg-surface">
        <div className="mx-auto max-w-7xl px-4 py-16 md:px-8 md:py-24">
          <Reveal>
            <h2 className="max-w-[22ch] text-3xl font-semibold tracking-tight md:text-4xl">How a single megabyte gets paid</h2>
          </Reveal>
          <ol className="mt-12 grid gap-10 md:grid-cols-4 md:gap-6">
            {flow.map((s, i) => (
              <Reveal key={s.title} delay={i * 0.08}>
                <li className="relative">
                  <div className="flex items-center gap-3">
                    <span className="grid size-10 place-items-center rounded-[var(--radius-control)] bg-accent-soft text-accent">
                      <s.icon size={20} weight="duotone" aria-hidden />
                    </span>
                    {i < flow.length - 1 && <span className="hidden h-px flex-1 bg-line-strong md:block" aria-hidden />}
                  </div>
                  <h3 className="mt-5 text-lg font-semibold tracking-tight">{s.title}</h3>
                  <p className="mt-2 max-w-[34ch] leading-relaxed text-ink-2">{s.body}</p>
                </li>
              </Reveal>
            ))}
          </ol>
        </div>
      </section>

      {/* Control and safety: bento */}
      <section className="mx-auto max-w-7xl px-4 py-16 md:px-8 md:py-24">
        <Reveal>
          <h2 className="max-w-[24ch] text-3xl font-semibold tracking-tight md:text-4xl">You decide what your connection is used for</h2>
        </Reveal>
        <div className="mt-12 grid gap-4 md:grid-cols-6">
          <Reveal className="md:col-span-4">
            <div className="flex h-full flex-col justify-between rounded-[var(--radius-panel)] bg-accent p-7 text-accent-ink md:p-9">
              <Eye size={28} weight="duotone" aria-hidden />
              <div className="mt-10">
                <h3 className="text-2xl font-semibold tracking-tight">See every site served through you</h3>
                <p className="mt-2 max-w-[52ch] leading-relaxed opacity-85">
                  The agent keeps a log of each destination, how many bytes moved, and what it earned. Content stays encrypted end to end, so nobody, including us, reads it.
                </p>
              </div>
            </div>
          </Reveal>
          <Reveal className="md:col-span-2" delay={0.06}>
            <div className="flex h-full flex-col rounded-[var(--radius-panel)] border border-line bg-surface-2 p-7">
              <Timer size={26} weight="duotone" className="text-accent" aria-hidden />
              <h3 className="mt-8 text-lg font-semibold tracking-tight">Caps and hours</h3>
              <p className="mt-2 leading-relaxed text-ink-2">Set a daily limit and the hours you share. Turn it off any time.</p>
            </div>
          </Reveal>
          <Reveal className="md:col-span-3" delay={0.04}>
            <div className="flex h-full flex-col rounded-[var(--radius-panel)] border border-line bg-surface p-7">
              <LockKey size={26} weight="duotone" className="text-accent" aria-hidden />
              <h3 className="mt-8 text-lg font-semibold tracking-tight">Your home network stays private</h3>
              <p className="mt-2 max-w-[44ch] leading-relaxed text-ink-2">
                The agent resolves every destination itself and refuses routers, local devices and private addresses, even behind a disguised domain.
              </p>
            </div>
          </Reveal>
          <Reveal className="md:col-span-3" delay={0.1}>
            <div className="flex h-full flex-col rounded-[var(--radius-panel)] border border-line bg-[linear-gradient(135deg,var(--accent-soft),var(--surface)_70%)] p-7">
              <Prohibit size={26} weight="duotone" className="text-accent" aria-hidden />
              <h3 className="mt-8 text-lg font-semibold tracking-tight">Only reviewed businesses, only listed sites</h3>
              <p className="mt-2 max-w-[44ch] leading-relaxed text-ink-2">
                Buyers pass a review, state their use case and get a fixed list of domains. Anything else is refused at the gateway.
              </p>
            </div>
          </Reveal>
        </div>
      </section>

      {/* Measured, not promised */}
      <section className="border-t border-line bg-surface">
        <div className="mx-auto grid max-w-7xl gap-10 px-4 py-16 md:px-8 md:py-24 lg:grid-cols-[1fr_1.4fr]">
          <Reveal>
            <h2 className="text-3xl font-semibold tracking-tight md:text-4xl">Measured on Fiber testnet</h2>
            <p className="mt-4 max-w-[44ch] leading-relaxed text-ink-2">
              From a run of this build in December 2026: a 20 MB download through one sharer, paid one megabyte at a time.
            </p>
          </Reveal>
          <Reveal delay={0.08}>
            <dl className="grid grid-cols-2 gap-x-8 gap-y-10 sm:grid-cols-4 lg:grid-cols-2 xl:grid-cols-4">
              {[
                { v: "272 ms", k: "Median payment time" },
                { v: "349 ms", k: "95th percentile" },
                { v: "21 of 21", k: "Payments settled" },
                { v: "9.4 MB/s", k: "Throughput while paying" },
              ].map((m) => (
                <div key={m.k}>
                  <dt className="text-sm text-ink-3">{m.k}</dt>
                  <dd className="tabular mt-2 font-mono text-3xl font-medium tracking-tight">{m.v}</dd>
                </div>
              ))}
            </dl>
          </Reveal>
        </div>
      </section>

      {/* Closing band */}
      <section className="mx-auto max-w-7xl px-4 py-16 md:px-8 md:py-24">
        <Reveal>
          <div className="flex flex-col items-start justify-between gap-8 rounded-[var(--radius-panel)] border border-line bg-surface-2 p-8 md:flex-row md:items-center md:p-12">
            <div>
              <h2 className="text-2xl font-semibold tracking-tight md:text-3xl">Run the agent, open a channel, earn.</h2>
              <p className="mt-2 max-w-[52ch] text-ink-2">The sharer app runs on your computer next to your own Fiber node. Earnings land in your channel, not in our database.</p>
            </div>
            <Link to="/share" className="inline-flex h-11 shrink-0 items-center gap-2 rounded-[var(--radius-control)] bg-accent px-5 font-medium text-accent-ink transition-colors hover:bg-accent-hover active:translate-y-px">
              Start sharing <ArrowRight size={16} weight="bold" />
            </Link>
          </div>
        </Reveal>
      </section>
    </>
  );
}
