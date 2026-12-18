import { Link, NavLink, Outlet, useLocation } from "react-router";
import { useEffect } from "react";
import { cx } from "./ui.tsx";

export function Logo({ className }: { className?: string }) {
  return (
    <Link to="/" className={cx("flex items-center gap-2 text-ink", className)} aria-label="PerByte Share home">
      <img src="/favicon.svg" alt="" className="size-6" />
      <span className="hidden text-[17px] font-bold tracking-tight [font-stretch:85%] min-[420px]:inline">PerByte</span>
    </Link>
  );
}

const nav = [
  { to: "/localview", label: "LocalView", short: "LocalView" },
  { to: "/network", label: "Network", short: "Network" },
  { to: "/live", label: "Receipts", short: "Receipts" },
  { to: "/share", label: "Share bandwidth", short: "Share" },
  { to: "/buyers", label: "For businesses", short: "Businesses" },
  { to: "/buyer", label: "Buyer console", short: "Console" },
];

export function Layout() {
  const { pathname } = useLocation();
  useEffect(() => {
    window.scrollTo(0, 0);
  }, [pathname]);
  return (
    <div className="flex min-h-[100dvh] flex-col">
      <header className="sticky top-0 z-20 border-b border-line bg-bg">
        <div className="mx-auto flex h-14 max-w-7xl items-stretch justify-between gap-3 px-4 sm:gap-6 md:px-8">
          <Logo className="shrink-0" />
          <nav aria-label="Main" className="-mb-px flex min-w-0 items-stretch gap-4 overflow-x-auto [scrollbar-width:none] sm:gap-6">
            {nav.map((n) => (
              <NavLink
                key={n.to}
                to={n.to}
                className={({ isActive }) =>
                  cx("flex items-center whitespace-nowrap border-b-2 text-sm transition-colors", isActive ? "border-ink font-medium text-ink" : "border-transparent text-ink-2 hover:text-ink")
                }
              >
                <span className="sm:hidden">{n.short}</span>
                <span className="hidden sm:inline">{n.label}</span>
              </NavLink>
            ))}
          </nav>
        </div>
      </header>
      <main className="flex-1">
        <Outlet />
      </main>
      <footer className="border-t border-line">
        <div className="mx-auto flex max-w-7xl flex-col gap-4 px-4 py-6 text-sm text-ink-3 md:flex-row md:items-center md:justify-between md:px-8">
          <p>PerByte Share runs on the Fiber Network testnet. Amounts are test CKB.</p>
          <div className="flex gap-5">
            <Link to="/share" className="hover:text-ink">Sharer app</Link>
            <Link to="/buyers/apply" className="hover:text-ink">Apply as a buyer</Link>
            <Link to="/admin" className="hover:text-ink">Operator</Link>
          </div>
        </div>
      </footer>
    </div>
  );
}

/** Page wrapper for app screens: consistent width, title row and spacing. */
export function Page({ title, description, actions, children, width = "wide" }: {
  title: string;
  description?: React.ReactNode;
  actions?: React.ReactNode;
  children: React.ReactNode;
  width?: "wide" | "narrow";
}) {
  useEffect(() => {
    document.title = `${title} | PerByte Share`;
  }, [title]);
  return (
    <div className={cx("mx-auto px-4 py-10 md:px-8 md:py-12", width === "wide" ? "max-w-7xl" : "max-w-3xl")}>
      <div className="mb-8 flex flex-col gap-4 border-b border-line pb-6 md:flex-row md:items-end md:justify-between">
        <div>
          <h1 className="text-3xl leading-[1.05] text-ink md:text-[40px]">{title}</h1>
          {description && <p className="mt-3 max-w-[65ch] leading-relaxed text-ink-2">{description}</p>}
        </div>
        {actions && <div className="flex flex-wrap gap-2">{actions}</div>}
      </div>
      {children}
    </div>
  );
}
