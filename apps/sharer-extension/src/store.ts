// Everything the sharer keeps between restarts, in the extension's own localStorage (offscreen
// documents cannot use chrome.storage). The Fiber node keeps its channel state in IndexedDB.
import { defaultSettings, type Job, type Settings } from "./shared.ts";
import { randomKey, type Keys } from "./fiber-host.ts";

const K = { keys: "pb.keys", settings: "pb.settings", tokens: "pb.tokens", usage: "pb.usage", earned: "pb.earned", jobs: "pb.jobs", total: "pb.totalBytes" };
const read = <T>(k: string, d: T): T => { try { const v = localStorage.getItem(k); return v ? (JSON.parse(v) as T) : d; } catch { return d; } };
const write = (k: string, v: unknown) => localStorage.setItem(k, JSON.stringify(v));
const today = (tz: string) => new Intl.DateTimeFormat("en-CA", { timeZone: tz }).format(new Date());

export class Store {
  settings: Settings;
  private usage: Record<string, number>;
  private jobs: Job[];
  private total: number;
  private dirty = false;

  constructor() {
    this.settings = { ...defaultSettings(), ...read<Partial<Settings>>(K.settings, {}) };
    this.usage = read(K.usage, {});
    // A job still marked running was cut off when the browser or extension last stopped.
    this.jobs = read<Job[]>(K.jobs, []).map((j) => (j.outcome == null ? { ...j, outcome: "interrupted" } : j));
    this.total = read(K.total, 0);
    setInterval(() => this.flush(), 2_000);
  }

  keys(): Keys {
    let k = read<Keys | null>(K.keys, null);
    if (!k) {
      k = { fiberKey: randomKey(), ckbKey: randomKey() };
      write(K.keys, k);
    }
    return k;
  }

  updateSettings(patch: Partial<Settings>) {
    this.settings = { ...this.settings, ...patch };
    write(K.settings, this.settings);
  }

  token(gateway: string, pubkey: string): string | null {
    return read<Record<string, string>>(K.tokens, {})[`${gateway}|${pubkey}`] ?? null;
  }

  setToken(gateway: string, pubkey: string, token: string | null) {
    const all = read<Record<string, string>>(K.tokens, {});
    if (token) all[`${gateway}|${pubkey}`] = token;
    else delete all[`${gateway}|${pubkey}`];
    write(K.tokens, all);
  }

  todayBytes() { return this.usage[today(this.settings.timezone)] ?? 0; }
  totalBytes() { return this.total; }

  addBytes(n: number) {
    const d = today(this.settings.timezone);
    this.usage[d] = (this.usage[d] ?? 0) + n;
    this.total += n;
    this.dirty = true;
  }

  earned(): bigint { return BigInt(read<string>(K.earned, "0")); }
  addEarned(n: bigint) { write(K.earned, (this.earned() + n).toString()); }

  pushJob(j: Job) {
    this.jobs.unshift(j);
    this.jobs.length = Math.min(this.jobs.length, 25);
    this.dirty = true;
  }
  recentJobs(): Job[] { return this.jobs; }

  private flush() {
    // Outcomes are set on the job objects in place, so jobs are always written.
    write(K.jobs, this.jobs);
    if (!this.dirty) return;
    this.dirty = false;
    const keep = Object.keys(this.usage).sort().slice(-14);
    this.usage = Object.fromEntries(keep.map((k) => [k, this.usage[k]!]));
    write(K.usage, this.usage);
    write(K.total, this.total);
    write(K.jobs, this.jobs);
  }
}
