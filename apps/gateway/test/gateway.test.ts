import { test } from "node:test";
import assert from "node:assert/strict";
import { EventEmitter } from "node:events";
import pino from "pino";
import { openDb, migrate } from "../src/db/index.ts";
import { Repo, API_KEY_PREFIX } from "../src/repo.ts";
import { parseProxyAuthorization } from "../src/proxy/auth.ts";
import { BuyerMeter } from "../src/metering.ts";
import { loadConfig } from "../src/config.ts";
import type { TunnelStream } from "../src/tunnel/session.ts";

const log = pino({ level: "silent" });
const basic = (s: string) => "Basic " + Buffer.from(s).toString("base64");

function newBuyer(repo: Repo, patterns = ["shop.example"]) {
  return repo.createBuyer({
    company: "Acme", website: "https://acme.example", contactName: "A B", contactEmail: "a@acme.example",
    country: "SG", category: "price_monitoring", useCase: "Monitoring our own product prices across regions.", patterns,
  });
}

test("migrations are idempotent", () => {
  const db = openDb(":memory:");
  assert.deepEqual(migrate(db), [], "second run applies nothing");
  const tables = (db.prepare("SELECT name FROM sqlite_master WHERE type = 'table' ORDER BY name").all() as { name: string }[]).map((r) => r.name);
  for (const t of ["buyers", "api_keys", "allowlist", "buyer_ledger", "topups", "sharers", "sessions", "streams", "payouts", "buyer_balances"]) assert.ok(tables.includes(t), t);
});

test("proxy credentials: api key and country routing", () => {
  assert.deepEqual(parseProxyAuthorization(basic("buyer:pb_test_abc")), { apiKey: "pb_test_abc" });
  assert.deepEqual(parseProxyAuthorization(basic("buyer-country-ng:pb_test_abc")), { apiKey: "pb_test_abc", country: "NG" });
  assert.deepEqual(parseProxyAuthorization(basic("x-country-KE-session-1:k:with:colons")), { apiKey: "k:with:colons", country: "KE" });
  assert.equal(parseProxyAuthorization(undefined), null);
  assert.equal(parseProxyAuthorization("Bearer abc"), null);
  assert.equal(parseProxyAuthorization(basic("nokey")), null);
  assert.equal(parseProxyAuthorization(basic("user:")), null);
});

test("sharer tokens: hashed, rotate on re-register, reject wrong token", () => {
  const repo = new Repo(openDb(":memory:"));
  const pk = "02" + "ab".repeat(32);
  const t1 = repo.registerSharer(pk, "NG");
  assert.ok(repo.authenticateSharer(pk, t1));
  const stored = repo.db.prepare("SELECT token_hash FROM sharers").get() as { token_hash: string };
  assert.notEqual(stored.token_hash, t1, "plaintext token is never stored");
  const t2 = repo.registerSharer(pk, "NG");
  assert.equal(repo.authenticateSharer(pk, t1), null, "old token stops working");
  assert.ok(repo.authenticateSharer(pk, t2));
  assert.equal(repo.authenticateSharer(pk, "nope"), null);
  assert.equal(repo.authenticateSharer("03" + "cd".repeat(32), t2), null);
});

test("buyer review, api keys and revocation", () => {
  const repo = new Repo(openDb(":memory:"));
  const id = newBuyer(repo, ["shop.example", "*.cdn.example"]);
  assert.deepEqual(repo.allowlist(id), [], "patterns pending until review");
  repo.reviewBuyer(id, "approved", null);
  assert.deepEqual(repo.allowlist(id), ["*.cdn.example", "shop.example"]);
  const key = repo.createApiKey(id);
  assert.ok(key.key.startsWith(API_KEY_PREFIX));
  assert.equal(repo.buyerByApiKey(key.key)?.id, id);
  assert.equal(repo.buyerByApiKey("pb_test_wrong"), null);
  repo.revokeApiKey(key.id);
  assert.equal(repo.buyerByApiKey(key.key), null);
});

test("ledger balance is the sum of entries (bigint-safe)", () => {
  const repo = new Repo(openDb(":memory:"));
  const id = newBuyer(repo);
  repo.addLedgerEntry(id, "topup", 2n ** 70n);
  repo.addLedgerEntry(id, "usage", -5n);
  assert.equal(repo.buyerBalance(id), 2n ** 70n - 5n);
  assert.equal(repo.ledgerSum(id), repo.buyerBalance(id), "running balance matches the ledger");
});

test("running balance: atomic with the ledger, rolls back with an outer transaction, backfills", async () => {
  const { transaction } = await import("../src/db/index.ts");
  const db = openDb(":memory:");
  const repo = new Repo(db);
  const id = newBuyer(repo);
  for (let i = 0; i < 50; i++) repo.addLedgerEntry(id, i % 5 === 0 ? "topup" : "usage", i % 5 === 0 ? 1_000_000n : -12_345n);
  assert.equal(repo.buyerBalance(id), repo.ledgerSum(id));

  const before = repo.buyerBalance(id);
  assert.throws(() => transaction(db, () => { repo.addLedgerEntry(id, "usage", -1n); throw new Error("boom"); }));
  assert.equal(repo.buyerBalance(id), before, "the nested write rolled back with the outer transaction");
  assert.equal(repo.ledgerSum(id), before);

  // Migration 2 backfills balances for ledgers written before it existed.
  db.exec("DELETE FROM buyer_balances; DELETE FROM schema_migrations WHERE id = 2; DROP TABLE buyer_balances;");
  assert.deepEqual(migrate(db), [2]);
  assert.equal(repo.buyerBalance(id), before);
});

class FakeStream extends EventEmitter {
  bytesUp = 0;
  bytesDown = 0;
  closeReason = "";
  destroyed = false;
  destroy() { this.destroyed = true; this.emit("close"); return this; }
}

test("buyer meter bills whole shannons, carries remainders, cuts at zero", () => {
  const repo = new Repo(openDb(":memory:"));
  const id = newBuyer(repo);
  const price = 3_000_000n; // per MiB
  const meter = new BuyerMeter(repo, price, log, 60_000);
  try {
    assert.match(meter.admit(repo.getBuyer(id)!) ?? "", /Insufficient balance/);
    repo.addLedgerEntry(id, "topup", 6_000_000n);
    assert.equal(meter.admit(repo.getBuyer(id)!), null);

    const s = new FakeStream();
    meter.track(id, s as unknown as TunnelStream, 1);
    s.bytesDown = 100; // 100 B × 3e6 / 1 MiB = 286.1 shannons: 286 billed, 0.1 carried
    meter.flush();
    assert.equal(repo.buyerBalance(id), 6_000_000n - 286n);
    s.bytesDown = 1_048_576; // one MiB total
    meter.flush();
    assert.equal(repo.buyerBalance(id), 3_000_000n, "exactly one MiB billed across both flushes");

    s.bytesUp = 1_048_576; // second MiB exhausts the balance
    meter.flush();
    assert.equal(repo.buyerBalance(id), 0n);
    assert.equal(s.destroyed, true, "streams cut when balance hits zero");
    assert.equal(s.closeReason, "balance exhausted");
  } finally {
    meter.close();
  }
});

test("config: a public production proxy must use TLS; buyers see the public address", () => {
  const base = { PERBYTE_ENV: "production", PERBYTE_ADMIN_TOKEN: "x".repeat(32) };
  assert.throws(() => loadConfig({ ...base, PERBYTE_PROXY_HOST: "0.0.0.0" }), /must use TLS/);
  assert.throws(() => loadConfig({ ...base, PERBYTE_PROXY_TLS_CERT: "/c.pem" }), /both/);
  const c = loadConfig({ ...base, PERBYTE_PROXY_HOST: "0.0.0.0", PERBYTE_PROXY_TLS_CERT: "/c.pem", PERBYTE_PROXY_TLS_KEY: "/k.pem", PERBYTE_PUBLIC_PROXY_URL: "https://perbyte.example.com:8890" });
  assert.deepEqual(c.proxy.public, { scheme: "https", host: "perbyte.example.com", port: 8890 });
  assert.deepEqual(loadConfig({}).proxy.public, { scheme: "http", host: "127.0.0.1", port: 8890 }, "dev default");
});

test("config: refuses loss-making prices and requires an admin token in production", () => {
  assert.throws(() => loadConfig({ PERBYTE_BUYER_PRICE_PER_MIB: "1", PERBYTE_SHARER_PRICE_PER_MIB: "2" }), /must exceed/);
  assert.throws(() => loadConfig({ PERBYTE_ENV: "production" }), /ADMIN_TOKEN/);
  const c = loadConfig({ PERBYTE_TICK_BYTES: String(512 * 1024) });
  assert.equal(c.terms.pricePerTick, "500000", "price per tick follows tick size");
});

test("reliability rows show where a sharer was routed (its verified exit), not the country it declared", () => {
  const repo = new Repo(openDb(":memory:"));
  const pk = "02" + "ef".repeat(32);
  const now = Date.now();
  repo.registerSharer(pk, "NG", now - 3_600_000);
  repo.startSession("s1", pk, "NG", now - 3_000_000);
  repo.endSession("s1", "socket closed (1000)", { bytes: 0, ticksPaid: 0, earned: 0n }, now - 1_000_000, { client: "browser", network: "Example ISP", country: "IN" });
  const [row] = repo.reliabilityStats(now - 86_400_000, now);
  assert.equal(row?.country, "IN");

  // With no session that recorded its route yet, the declared country is all there is.
  const other = "03" + "ef".repeat(32);
  repo.registerSharer(other, "KE", now - 3_600_000);
  repo.startSession("s2", other, "KE", now - 600_000);
  assert.equal(repo.reliabilityStats(now - 86_400_000, now).find((r) => r.pubkey === other)?.country, "KE");
});
