import { useState, type FormEvent } from "react";
import { Link } from "react-router";
import { CheckCircle } from "@phosphor-icons/react";
import { ApiError, gateway, type BuyerSignup } from "../lib/api.ts";
import { CATEGORY_LABELS } from "../lib/format.ts";
import { Page } from "../components/Layout.tsx";
import { Button, Field, Input, Notice, Panel, Select, Textarea } from "../components/ui.tsx";

type Errors = Partial<Record<keyof BuyerSignup, string>>;

const COUNTRIES = ["ID", "SG", "MY", "TH", "VN", "PH", "IN", "NG", "KE", "BR", "US", "GB", "DE"];

function validate(f: BuyerSignup): Errors {
  const e: Errors = {};
  if (f.company.trim().length < 2) e.company = "Enter your company name.";
  try {
    const u = new URL(f.website);
    if (!/^https?:$/.test(u.protocol)) throw new Error();
  } catch {
    e.website = "Enter a full address, like https://yourcompany.com.";
  }
  if (f.contactName.trim().length < 2) e.contactName = "Enter a contact name.";
  if (!/^[^\s@]+@[^\s@]+\.[^\s@]+$/.test(f.contactEmail)) e.contactEmail = "Enter a valid work email.";
  if (f.useCase.trim().length < 20) e.useCase = "Describe what you will use it for in at least 20 characters.";
  if (f.patterns.length === 0) e.patterns = "List at least one domain.";
  else {
    const bad = f.patterns.find((p) => !/^(\*\.)?([a-z0-9-]+\.)+[a-z]{2,}$/.test(p));
    if (bad) e.patterns = `"${bad}" is not a domain. Use forms like shop.example.com or *.example.com.`;
  }
  return e;
}

export function Apply() {
  const [form, setForm] = useState({ company: "", website: "", contactName: "", contactEmail: "", country: "ID", category: "ad_verification", useCase: "", patternsText: "" });
  const [errors, setErrors] = useState<Errors>({});
  const [submitError, setSubmitError] = useState<string | null>(null);
  const [busy, setBusy] = useState(false);
  const [done, setDone] = useState<string | null>(null);

  const set = (k: keyof typeof form) => (e: { target: { value: string } }) => setForm((f) => ({ ...f, [k]: e.target.value }));

  const submit = async (ev: FormEvent) => {
    ev.preventDefault();
    const payload: BuyerSignup = {
      company: form.company.trim(),
      website: form.website.trim(),
      contactName: form.contactName.trim(),
      contactEmail: form.contactEmail.trim(),
      country: form.country,
      category: form.category,
      useCase: form.useCase.trim(),
      patterns: form.patternsText.split(/[\s,]+/).map((p) => p.trim().toLowerCase()).filter(Boolean),
    };
    const v = validate(payload);
    setErrors(v);
    setSubmitError(null);
    if (Object.keys(v).length) return;
    setBusy(true);
    try {
      const r = await gateway.signup(payload);
      setDone(r.id);
    } catch (err) {
      setSubmitError(err instanceof ApiError ? err.message : "Something went wrong. Try again.");
    } finally {
      setBusy(false);
    }
  };

  if (done) {
    return (
      <Page title="Application received" width="narrow">
        <Panel className="p-8">
          <CheckCircle size={36} weight="duotone" className="text-accent" aria-hidden />
          <h2 className="mt-4 text-xl font-semibold tracking-tight">Thanks. A person will review it.</h2>
          <p className="mt-2 text-ink-2">
            When your application is approved you will receive an API key. Use it to sign in to the buyer console, top up and connect.
          </p>
          <p className="mt-4 text-sm text-ink-3">Reference: <span className="font-mono">{done}</span></p>
          <Link to="/buyer" className="mt-6 inline-flex h-10 items-center rounded-[var(--radius-control)] border border-line-strong px-4 text-sm font-medium hover:border-ink-3">Go to the buyer console</Link>
        </Panel>
      </Page>
    );
  }

  const err = (k: keyof BuyerSignup) => ({ "aria-invalid": errors[k] ? true : undefined, "aria-describedby": errors[k] ? `${k}-error` : `${k}-hint` });

  return (
    <Page title="Apply for buyer access" description="Tell us who you are and what you will use residential bandwidth for. Approved accounts can reach only the domains listed here." width="narrow">
      <Panel>
        <form onSubmit={submit} noValidate className="grid gap-6 p-6 md:grid-cols-2 md:p-8">
          <Field label="Company" htmlFor="company" error={errors.company}>
            <Input id="company" autoComplete="organization" value={form.company} onChange={set("company")} {...err("company")} />
          </Field>
          <Field label="Website" htmlFor="website" error={errors.website}>
            <Input id="website" type="url" inputMode="url" placeholder="https://" value={form.website} onChange={set("website")} {...err("website")} />
          </Field>
          <Field label="Contact name" htmlFor="contactName" error={errors.contactName}>
            <Input id="contactName" autoComplete="name" value={form.contactName} onChange={set("contactName")} {...err("contactName")} />
          </Field>
          <Field label="Work email" htmlFor="contactEmail" error={errors.contactEmail}>
            <Input id="contactEmail" type="email" autoComplete="email" value={form.contactEmail} onChange={set("contactEmail")} {...err("contactEmail")} />
          </Field>
          <Field label="Company country" htmlFor="country">
            <Select id="country" value={form.country} onChange={set("country")}>
              {COUNTRIES.map((c) => <option key={c} value={c}>{new Intl.DisplayNames(["en"], { type: "region" }).of(c)}</option>)}
            </Select>
          </Field>
          <Field label="Use case" htmlFor="category">
            <Select id="category" value={form.category} onChange={set("category")}>
              {Object.entries(CATEGORY_LABELS).map(([k, v]) => <option key={k} value={k}>{v}</option>)}
            </Select>
          </Field>
          <Field className="md:col-span-2" label="What will you do with it?" htmlFor="useCase" error={errors.useCase} hint="Which markets, which sites, roughly how much traffic per month.">
            <Textarea id="useCase" value={form.useCase} onChange={set("useCase")} {...err("useCase")} />
          </Field>
          <Field className="md:col-span-2" label="Domains you need to reach" htmlFor="patterns" error={errors.patterns} hint="One per line. Use *.example.com to include all subdomains.">
            <Textarea id="patterns" className="font-mono text-sm" placeholder={"shop.example.com\n*.cdn.example.com"} value={form.patternsText} onChange={set("patternsText")} {...err("patterns")} />
          </Field>
          {submitError && <div className="md:col-span-2"><Notice tone="danger" title="Could not submit">{submitError}</Notice></div>}
          <div className="flex items-center justify-between gap-4 md:col-span-2">
            <p className="text-sm text-ink-3">We use these details only to review your account.</p>
            <Button type="submit" busy={busy}>{busy ? "Submitting" : "Submit application"}</Button>
          </div>
        </form>
      </Panel>
    </Page>
  );
}
