// Local state of the sharer agent: registration token, sharing settings, a log of every
// destination served (the sharer's transparency view), per-day usage and paid ticks.
import fs from "node:fs";
import path from "node:path";
import { DatabaseSync } from "node:sqlite";
import { SharingSettings } from "@perbyte/protocol";

const SCHEMA = `
  CREATE TABLE IF NOT EXISTS kv (key TEXT PRIMARY KEY, value TEXT NOT NULL);
  CREATE TABLE IF NOT EXISTS activity (
    id          INTEGER PRIMARY KEY AUTOINCREMENT,
    session_id  TEXT NOT NULL,
    stream_id   INTEGER NOT NULL,
    host        TEXT NOT NULL,
    port        INTEGER NOT NULL,
    category    TEXT NOT NULL,
    buyer_ref   TEXT NOT NULL,
    opened_at   INTEGER NOT NULL,
    closed_at   INTEGER,
    bytes       INTEGER NOT NULL DEFAULT 0,
    outcome     TEXT
  );
  CREATE INDEX IF NOT EXISTS activity_time ON activity(opened_at);
  CREATE TABLE IF NOT EXISTS usage_days (day TEXT PRIMARY KEY, bytes INTEGER NOT NULL);
  CREATE TABLE IF NOT EXISTS earnings (
    payment_hash TEXT PRIMARY KEY,
    session_id   TEXT NOT NULL,
    seq          INTEGER NOT NULL,
    amount       TEXT NOT NULL,
    invoice      TEXT NOT NULL,
    status       TEXT NOT NULL CHECK (status IN ('open','paid','expired')),
    created_at   INTEGER NOT NULL,
    paid_at      INTEGER
  );
  CREATE INDEX IF NOT EXISTS earnings_time ON earnings(paid_at);
`;

export const DEFAULT_SETTINGS: SharingSettings = {
  dailyCapBytes: 2 * 1024 ** 3,
  allowedHours: [],
  timezone: "UTC",
  blockedCategories: [],
  maxStreams: 64,
};

export class AgentStore {
  readonly db: DatabaseSync;

  constructor(file: string) {
    if (file !== ":memory:") fs.mkdirSync(path.dirname(path.resolve(file)), { recursive: true });
    this.db = new DatabaseSync(file);
    this.db.exec("PRAGMA journal_mode = WAL; PRAGMA busy_timeout = 5000;");
    this.db.exec(SCHEMA);
  }

  get(key: string): string | null {
    return (this.db.prepare("SELECT value FROM kv WHERE key = ?").get(key) as { value: string } | undefined)?.value ?? null;
  }

  set(key: string, value: string) {
    this.db.prepare("INSERT INTO kv (key, value) VALUES (?, ?) ON CONFLICT(key) DO UPDATE SET value = excluded.value").run(key, value);
  }

  settings(timezone: string): SharingSettings {
    const raw = this.get("settings");
    const parsed = raw ? SharingSettings.safeParse(JSON.parse(raw)) : null;
    return parsed?.success ? parsed.data : { ...DEFAULT_SETTINGS, timezone };
  }

  saveSettings(s: SharingSettings) {
    this.set("settings", JSON.stringify(SharingSettings.parse(s)));
  }

  get enabled(): boolean {
    return this.get("enabled") !== "false";
  }

  set enabled(v: boolean) {
    this.set("enabled", String(v));
  }

  // ── activity (transparency log) ───────────────────────────────────────────
  logOpen(a: { sessionId: string; streamId: number; host: string; port: number; category: string; buyerRef: string }, now = Date.now()): number {
    const r = this.db.prepare("INSERT INTO activity (session_id, stream_id, host, port, category, buyer_ref, opened_at) VALUES (?, ?, ?, ?, ?, ?, ?)")
      .run(a.sessionId, a.streamId, a.host, a.port, a.category, a.buyerRef, now);
    return Number(r.lastInsertRowid);
  }

  logClose(id: number, bytes: number, outcome: string, now = Date.now()) {
    this.db.prepare("UPDATE activity SET closed_at = ?, bytes = ?, outcome = ? WHERE id = ?").run(now, bytes, outcome, id);
  }

  recentActivity(limit = 100) {
    return this.db.prepare("SELECT * FROM activity ORDER BY id DESC LIMIT ?").all(limit);
  }

  // ── usage per local day (for the daily cap) ───────────────────────────────
  addUsage(day: string, bytes: number) {
    this.db.prepare("INSERT INTO usage_days (day, bytes) VALUES (?, ?) ON CONFLICT(day) DO UPDATE SET bytes = bytes + excluded.bytes").run(day, bytes);
  }

  usage(day: string): number {
    return (this.db.prepare("SELECT bytes FROM usage_days WHERE day = ?").get(day) as { bytes: number } | undefined)?.bytes ?? 0;
  }

  // ── earnings (one row per invoice) ────────────────────────────────────────
  invoiceIssued(e: { paymentHash: string; sessionId: string; seq: number; amount: bigint; invoice: string }, now = Date.now()) {
    this.db.prepare("INSERT INTO earnings (payment_hash, session_id, seq, amount, invoice, status, created_at) VALUES (?, ?, ?, ?, ?, 'open', ?)")
      .run(e.paymentHash, e.sessionId, e.seq, e.amount.toString(), e.invoice, now);
  }

  invoicePaid(paymentHash: string, now = Date.now()) {
    this.db.prepare("UPDATE earnings SET status = 'paid', paid_at = ? WHERE payment_hash = ? AND status = 'open'").run(now, paymentHash);
  }

  invoiceExpired(paymentHash: string) {
    this.db.prepare("UPDATE earnings SET status = 'expired' WHERE payment_hash = ? AND status = 'open'").run(paymentHash);
  }

  /** Paid ticks and earnings since `sinceMs`. All-time totals (sinceMs = 0) include pruned history. */
  totals(sinceMs = 0): { paidTicks: number; earned: bigint } {
    const rows = this.db.prepare("SELECT amount FROM earnings WHERE status = 'paid' AND paid_at >= ?").all(sinceMs) as { amount: string }[];
    let paidTicks = rows.length;
    let earned = rows.reduce((s, r) => s + BigInt(r.amount), 0n);
    if (sinceMs === 0) {
      paidTicks += Number(this.get("archived_ticks") ?? "0");
      earned += BigInt(this.get("archived_earned") ?? "0");
    }
    return { paidTicks, earned };
  }

  /**
   * Drops local history older than `retentionDays`: closed activity rows (which destinations were
   * served) and settled invoice rows. Paid invoices are folded into an all-time total first, so
   * "earned in total" stays right. Usage days are kept 3 times longer (they are only byte counts).
   */
  prune(retentionDays: number, now = Date.now()): { activity: number; earnings: number } {
    const cutoff = now - retentionDays * 86_400_000;
    this.db.exec("BEGIN IMMEDIATE");
    try {
      const activity = Number(this.db.prepare("DELETE FROM activity WHERE closed_at IS NOT NULL AND closed_at < ?").run(cutoff).changes);
      const old = this.db.prepare("SELECT amount FROM earnings WHERE status = 'paid' AND paid_at < ?").all(cutoff) as { amount: string }[];
      if (old.length > 0) {
        this.set("archived_ticks", String(Number(this.get("archived_ticks") ?? "0") + old.length));
        this.set("archived_earned", (BigInt(this.get("archived_earned") ?? "0") + old.reduce((s, r) => s + BigInt(r.amount), 0n)).toString());
      }
      const earnings = Number(this.db.prepare("DELETE FROM earnings WHERE status != 'open' AND COALESCE(paid_at, created_at) < ?").run(cutoff).changes);
      const oldestDay = new Date(now - 3 * retentionDays * 86_400_000).toISOString().slice(0, 10);
      this.db.prepare("DELETE FROM usage_days WHERE day < ?").run(oldestDay);
      this.db.exec("COMMIT");
      return { activity, earnings };
    } catch (err) {
      this.db.exec("ROLLBACK");
      throw err;
    }
  }

  recentEarnings(limit = 50) {
    return this.db.prepare("SELECT payment_hash, session_id, seq, amount, status, created_at, paid_at FROM earnings ORDER BY created_at DESC LIMIT ?").all(limit);
  }
}

/** Local calendar day (YYYY-MM-DD) in `timezone`, used for the daily cap. */
export function localDay(timezone: string, now = new Date()): string {
  return new Intl.DateTimeFormat("en-CA", { timeZone: timezone, year: "numeric", month: "2-digit", day: "2-digit" }).format(now);
}

export function localHour(timezone: string, now = new Date()): number {
  return Number(new Intl.DateTimeFormat("en-GB", { timeZone: timezone, hour: "2-digit", hourCycle: "h23" }).format(now));
}
