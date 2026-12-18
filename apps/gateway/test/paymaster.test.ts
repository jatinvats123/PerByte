// Payouts left "sending" by an earlier run are settled from the node's own record on start.
import { test } from "node:test";
import assert from "node:assert/strict";
import pino from "pino";
import { openDb, migrate } from "../src/db/index.ts";
import { Paymaster, type PayerNode } from "../src/paymaster.ts";

test("payouts left sending by an earlier run are reconciled from the node", async () => {
  const db = openDb(":memory:");
  migrate(db);
  db.prepare("INSERT INTO sharers (pubkey, token_hash, country, created_at) VALUES ('02aa', 'x', 'IN', 0)").run();
  db.prepare("INSERT INTO sessions (id, sharer_pubkey, country, started_at) VALUES ('s1', '02aa', 'IN', 0)").run();
  const old = Date.now() - 120_000;
  for (const [hash, seq] of [["0x01", 1], ["0x02", 2], ["0x03", 3]] as const) {
    db.prepare("INSERT INTO payouts (payment_hash, session_id, sharer_pubkey, seq, amount, status, created_at) VALUES (?, 's1', '02aa', ?, '1000000', 'sending', ?)").run(hash, seq, old);
  }
  const node = {
    async getPayment(hash: string) {
      if (hash === "0x01") return { payment_hash: hash, status: "Success", fee: "0x3e8", payment_preimage: "0xpre", created_at: "0x0", last_updated_at: "0x0" };
      if (hash === "0x02") return { payment_hash: hash, status: "Failed", failed_error: "no path found", fee: "0x0", created_at: "0x0", last_updated_at: "0x0" };
      throw new Error("payment not found");
    },
  } as unknown as PayerNode;
  const pm = new Paymaster(node, db, pino({ level: "silent" }), { paymentTimeoutMs: 1_000 });
  await new Promise((r) => setTimeout(r, 100));
  await pm.close();
  const rows = db.prepare("SELECT payment_hash h, status, preimage, error FROM payouts ORDER BY seq").all() as { h: string; status: string; preimage: string | null; error: string | null }[];
  assert.deepEqual(rows.map((r) => r.status), ["success", "failed", "failed"]);
  assert.equal(rows[0]!.preimage, "0xpre");
  assert.equal(rows[1]!.error, "no path found");
});
