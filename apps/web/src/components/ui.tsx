import { useState, type ButtonHTMLAttributes, type InputHTMLAttributes, type ReactNode, type SelectHTMLAttributes, type TextareaHTMLAttributes } from "react";
import { Check, Copy, Warning, WarningCircle } from "@phosphor-icons/react";

const cx = (...c: (string | false | null | undefined)[]) => c.filter(Boolean).join(" ");
export { cx };

type Variant = "primary" | "secondary" | "ghost" | "danger";

const variants: Record<Variant, string> = {
  primary: "bg-primary text-primary-ink hover:bg-primary-hover",
  secondary: "bg-transparent text-ink border border-line-strong hover:border-ink hover:bg-surface",
  ghost: "text-ink-2 hover:text-ink hover:bg-surface-2",
  danger: "bg-transparent text-danger border border-line-strong hover:border-danger",
};

/** Button look for links and anchors that act as buttons. */
export function buttonClass(variant: Variant = "primary", className?: string) {
  return cx(
    "inline-flex h-10 items-center justify-center gap-2 whitespace-nowrap rounded-[var(--radius-control)] px-4 text-sm font-medium",
    "transition-[background-color,border-color,color,transform] duration-150 active:translate-y-px disabled:pointer-events-none disabled:opacity-50",
    variants[variant],
    className,
  );
}

export function Button({ variant = "primary", busy, className, children, ...rest }: ButtonHTMLAttributes<HTMLButtonElement> & { variant?: Variant; busy?: boolean }) {
  return (
    <button className={buttonClass(variant, className)} disabled={busy || rest.disabled} aria-busy={busy || undefined} {...rest}>
      {children}
    </button>
  );
}

export function Panel({ className, children, as: As = "section" }: { className?: string; children: ReactNode; as?: "section" | "div" | "article" }) {
  return <As className={cx("min-w-0 rounded-[var(--radius-panel)] border border-line bg-surface", className)}>{children}</As>;
}

export function PanelHeader({ title, action, description }: { title: ReactNode; action?: ReactNode; description?: ReactNode }) {
  return (
    <div className="flex flex-wrap items-start justify-between gap-x-4 gap-y-3 border-b border-line px-5 py-3.5">
      <div>
        <h2 className="text-base font-bold text-ink [font-stretch:92%]">{title}</h2>
        {description && <p className="mt-0.5 text-sm text-ink-3">{description}</p>}
      </div>
      {action}
    </div>
  );
}

interface FieldProps {
  label: string;
  htmlFor: string;
  hint?: ReactNode;
  error?: string | null;
  children: ReactNode;
  className?: string;
}

export function Field({ label, htmlFor, hint, error, children, className }: FieldProps) {
  return (
    <div className={cx("flex flex-col gap-2", className)}>
      <label htmlFor={htmlFor} className="text-sm font-medium text-ink">{label}</label>
      {children}
      {error ? (
        <p id={`${htmlFor}-error`} className="flex items-center gap-1.5 text-sm text-danger"><WarningCircle size={16} weight="bold" aria-hidden />{error}</p>
      ) : hint ? (
        <p id={`${htmlFor}-hint`} className="text-sm text-ink-3">{hint}</p>
      ) : null}
    </div>
  );
}

const control =
  "w-full rounded-[var(--radius-control)] border border-line-strong bg-surface px-3 text-[15px] text-ink placeholder:text-ink-3 transition-colors hover:border-ink-3 focus:border-accent focus:outline-none focus:ring-2 focus:ring-accent/25 aria-[invalid=true]:border-danger";

export function Input({ className, ...rest }: InputHTMLAttributes<HTMLInputElement>) {
  return <input className={cx(control, "h-10", className)} {...rest} />;
}

export function Select({ className, children, ...rest }: SelectHTMLAttributes<HTMLSelectElement>) {
  return <select className={cx(control, "h-10 pr-8", className)} {...rest}>{children}</select>;
}

export function Textarea({ className, ...rest }: TextareaHTMLAttributes<HTMLTextAreaElement>) {
  return <textarea className={cx(control, "min-h-28 py-2.5 leading-relaxed", className)} {...rest} />;
}

export function Stat({ label, value, sub, className }: { label: string; value: ReactNode; sub?: ReactNode; className?: string }) {
  return (
    <div className={cx("flex flex-col gap-1", className)}>
      <span className="text-sm text-ink-3">{label}</span>
      <span className="tabular font-mono text-[26px] font-medium leading-tight tracking-tight text-ink">{value}</span>
      {sub && <span className="text-sm text-ink-3">{sub}</span>}
    </div>
  );
}

export function Skeleton({ className }: { className?: string }) {
  return <div className={cx("skeleton", className)} aria-hidden />;
}

export function Empty({ icon, title, children }: { icon: ReactNode; title: string; children?: ReactNode }) {
  return (
    <div className="flex flex-col items-start gap-1 px-5 py-10">
      <div className="mb-2 text-ink-3">{icon}</div>
      <p className="font-semibold text-ink">{title}</p>
      {children && <div className="max-w-sm text-sm text-ink-3">{children}</div>}
    </div>
  );
}

export function Notice({ tone = "warn", title, children, action }: { tone?: "warn" | "danger" | "accent"; title: string; children?: ReactNode; action?: ReactNode }) {
  const tones = {
    warn: "border-warn bg-warn-soft text-warn",
    danger: "border-danger bg-danger-soft text-danger",
    accent: "border-accent bg-accent-soft text-accent",
  };
  return (
    <div role={tone === "danger" ? "alert" : "status"} className={cx("flex items-start gap-3 border-l-2 px-4 py-3", tones[tone])}>
      <Warning size={18} weight="bold" className="mt-0.5 shrink-0" aria-hidden />
      <div className="flex-1 text-sm">
        <p className="font-medium">{title}</p>
        {children && <div className="mt-0.5 text-ink-2">{children}</div>}
      </div>
      {action}
    </div>
  );
}

export function Badge({ tone = "neutral", children }: { tone?: "neutral" | "accent" | "warn" | "danger"; children: ReactNode }) {
  const tones = {
    neutral: "border-line-strong text-ink-2",
    accent: "border-accent/40 text-accent",
    warn: "border-warn/40 text-warn",
    danger: "border-danger/40 text-danger",
  };
  return <span className={cx("inline-flex h-6 items-center rounded-[var(--radius-control)] border px-2 text-xs font-medium", tones[tone])}>{children}</span>;
}

export function CopyField({ label, value, secret, id }: { label: string; value: string; secret?: boolean; id: string }) {
  const [copied, setCopied] = useState(false);
  const [revealed, setRevealed] = useState(!secret);
  const copy = async () => {
    await navigator.clipboard.writeText(value);
    setCopied(true);
    setTimeout(() => setCopied(false), 1500);
  };
  return (
    <div className="flex flex-col gap-2">
      <label htmlFor={id} className="text-sm font-medium text-ink">{label}</label>
      <div className="flex gap-2">
        <input
          id={id}
          readOnly
          value={revealed ? value : "•".repeat(Math.min(32, value.length))}
          className={cx(control, "h-10 min-w-0 flex-1 font-mono text-sm")}
          onFocus={(e) => revealed && e.currentTarget.select()}
        />
        {secret && (
          <Button variant="secondary" type="button" onClick={() => setRevealed((r) => !r)}>{revealed ? "Hide" : "Show"}</Button>
        )}
        <Button variant="secondary" type="button" onClick={copy} aria-label={`Copy ${label}`}>
          {copied ? <Check size={16} weight="bold" /> : <Copy size={16} />}
        </Button>
      </div>
    </div>
  );
}

export function Toggle({ checked, onChange, label, disabled }: { checked: boolean; onChange: (v: boolean) => void; label: string; disabled?: boolean }) {
  return (
    <button
      type="button"
      role="switch"
      aria-checked={checked}
      aria-label={label}
      disabled={disabled}
      onClick={() => onChange(!checked)}
      className={cx(
        "relative inline-flex h-7 w-12 shrink-0 items-center rounded-[var(--radius-control)] border transition-colors disabled:opacity-50",
        checked ? "border-accent-fill bg-accent-fill" : "border-line-strong bg-surface-2",
      )}
    >
      <span className={cx("inline-block size-5 rounded-[2px] bg-surface transition-transform", checked ? "translate-x-6" : "translate-x-1")} />
    </button>
  );
}
