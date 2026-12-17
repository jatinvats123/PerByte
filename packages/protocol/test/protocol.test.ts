import { test } from "node:test";
import assert from "node:assert/strict";
import {
  MIB,
  PROTOCOL_VERSION,
  PayGuard,
  SharerLedger,
  bytesForBalance,
  checkDestination,
  chunk,
  costForBytes,
  decodeData,
  encodeData,
  encodeMessage,
  isPrivateAddress,
  matchesPattern,
  normalizeHost,
  parseAgentMessage,
  parseGatewayMessage,
  ticksStarted,
  validatePattern,
} from "../src/index.ts";

const terms = { tickBytes: MIB, creditTicks: 1, cutoffMs: 5000 };

test("ticksStarted counts partially used ticks", () => {
  assert.equal(ticksStarted(0, MIB), 0);
  assert.equal(ticksStarted(1, MIB), 1);
  assert.equal(ticksStarted(MIB, MIB), 1);
  assert.equal(ticksStarted(MIB + 1, MIB), 2);
});

test("SharerLedger keeps invoices ahead of usage and pauses at the allowance", () => {
  const l = new SharerLedger(terms);
  assert.equal(l.invoicesNeeded(), 1, "one invoice up front (lookahead = creditTicks)");
  assert.equal(l.nextSeq(), 1);
  assert.equal(l.invoicesNeeded(), 0);
  assert.equal(l.allowanceBytes, MIB, "credit of one tick before any payment");

  assert.equal(l.record(MIB - 1, 0), false);
  assert.equal(l.paused, false);
  assert.equal(l.invoicesNeeded(), 1, "tick 1 started, so stay one ahead: invoice tick 2 now");
  assert.equal(l.record(1, 10), true, "hitting the allowance pauses");
  assert.equal(l.paused, true);
  assert.equal(l.shouldCut(10 + 4999), false);
  assert.equal(l.shouldCut(10 + 5000), true);

  assert.equal(l.markPaid(1), true, "payment lifts the pause");
  assert.equal(l.paused, false);
  assert.equal(l.allowanceBytes, 2 * MIB);
  assert.equal(l.markPaid(1), false, "idempotent");
  assert.equal(l.ticksPaid, 1);
});

test("SharerLedger re-invoices expired ticks with fresh sequence numbers", () => {
  const l = new SharerLedger(terms);
  const s1 = l.nextSeq();
  l.markExpired(s1);
  assert.equal(l.invoicesNeeded(), 1);
  assert.equal(l.nextSeq(), 2);
  assert.deepEqual(l.outstanding(), [2]);
  assert.throws(() => l.markPaid(99), RangeError);
});

test("PayGuard refuses invoices ahead of observed traffic, then accepts as bytes arrive", () => {
  const g = new PayGuard({ tickBytes: MIB, prepayTicks: 1 });
  assert.deepEqual(g.check(1), { pay: true }, "first tick is prepaid");
  g.recordPaid(1);
  const early = g.check(2);
  assert.equal(early.pay, false);
  assert.equal(early.pay === false && early.retry, true);
  g.observe(1);
  assert.deepEqual(g.check(2), { pay: true });
  g.recordPaid(2);
  assert.equal(g.check(2).pay, false, "no double payment");
  assert.equal(g.check(0).pay, false);
});

test("PayGuard pays a re-issued invoice after an expiry, and a failed payment frees its slot", () => {
  const ledger = new SharerLedger(terms);
  const g = new PayGuard({ tickBytes: MIB, prepayTicks: ledger.lookahead });
  const first = ledger.nextSeq();
  ledger.markExpired(first); // gateway never paid it
  assert.equal(ledger.invoicesNeeded(), 1);
  const replacement = ledger.nextSeq();
  assert.equal(replacement, 2);
  assert.deepEqual(g.check(replacement), { pay: true }, "new seq is fine: still only one tick owed");
  g.recordPaid(replacement);
  assert.equal(g.check(3).pay, false, "but not a second tick before traffic");
  g.release(replacement); // payment failed
  assert.deepEqual(g.check(3), { pay: true });
});

test("simulated session: every byte is paid, exposure never exceeds the credit", () => {
  const ledger = new SharerLedger(terms);
  const guard = new PayGuard({ tickBytes: MIB, prepayTicks: ledger.lookahead });
  const total = 37 * MIB + 12345;
  let sent = 0;
  let maxUnpaidBytes = 0;
  while (sent < total) {
    // agent issues what the ledger asks for; gateway pays what the guard allows
    for (let i = ledger.invoicesNeeded(); i > 0; i--) {
      const seq = ledger.nextSeq();
      if (guard.check(seq).pay) { guard.recordPaid(seq); ledger.markPaid(seq); }
    }
    for (const seq of ledger.outstanding()) if (guard.check(seq).pay) { guard.recordPaid(seq); ledger.markPaid(seq); }
    const n = Math.min(ledger.headroomBytes, 300_000, total - sent);
    assert.ok(n > 0, "a prompt payer never stalls the stream");
    ledger.record(n);
    guard.observe(n);
    sent += n;
    maxUnpaidBytes = Math.max(maxUnpaidBytes, ledger.bytesServed - ledger.ticksPaid * MIB);
  }
  assert.equal(ledger.bytesServed, total);
  assert.ok(maxUnpaidBytes <= terms.creditTicks * MIB);
  assert.ok(ledger.ticksPaid >= ticksStarted(total, MIB), "all used ticks paid");
  assert.ok(ledger.ticksPaid <= ticksStarted(total, MIB) + ledger.lookahead, "overpayment bounded by lookahead");
});

test("data frames round-trip and reject malformed input", () => {
  const payload = new Uint8Array([1, 2, 3, 250]);
  const f = encodeData(42, payload);
  const d = decodeData(f)!;
  assert.equal(d.streamId, 42);
  assert.deepEqual(d.payload, payload);
  assert.equal(decodeData(new Uint8Array([1, 0, 0])), null);
  assert.equal(decodeData(new Uint8Array([9, 0, 0, 0, 1])), null);
  assert.equal(decodeData(new Uint8Array([1, 0, 0, 0, 0])), null, "stream 0 invalid");
  assert.throws(() => encodeData(1, new Uint8Array(64 * 1024 + 1)), RangeError);
  assert.equal([...chunk(new Uint8Array(150_000))].length, 3);
});

test("control messages validate strictly", () => {
  const hello = {
    type: "hello", protocol: PROTOCOL_VERSION, agentVersion: "0.1.0",
    fiberPubkey: "03386e193019" + "0".repeat(54), country: "NG",
    settings: { dailyCapBytes: 0, allowedHours: [], timezone: "Africa/Lagos", blockedCategories: [], maxStreams: 32 },
    token: "x".repeat(32),
  };
  const ok = parseAgentMessage(JSON.stringify(hello));
  assert.equal(ok.ok, true);
  assert.equal(parseAgentMessage(JSON.stringify({ ...hello, country: "ng" })).ok, false);
  assert.equal(parseAgentMessage("{not json").ok, false);
  assert.equal(parseGatewayMessage(encodeMessage({ type: "open", streamId: 1, host: "example.com", port: 443, category: "app_qa", buyerRef: "b1" })).ok, true);
  assert.equal(parseGatewayMessage(JSON.stringify({ type: "open", streamId: 0, host: "x", port: 443, category: "app_qa", buyerRef: "b" })).ok, false);
});

test("allowlist patterns", () => {
  assert.equal(normalizeHost("Example.COM."), "example.com");
  assert.equal(normalizeHost("localhost"), null);
  assert.equal(matchesPattern("example.com", "example.com"), true);
  assert.equal(matchesPattern("www.example.com", "example.com"), false);
  assert.equal(matchesPattern("www.example.com", "*.example.com"), true);
  assert.equal(matchesPattern("example.com", "*.example.com"), false);
  assert.equal(matchesPattern("evilexample.com", "*.example.com"), false);
  assert.equal(validatePattern("*.shop.co.id"), null);
  assert.ok(validatePattern("10.0.0.1"));
  const allow = { patterns: ["*.tokopedia.com", "shopee.co.id"], ports: [443] };
  assert.deepEqual(checkDestination("www.tokopedia.com", 443, allow), { allowed: true });
  assert.equal(checkDestination("www.tokopedia.com", 22, allow).allowed, false);
  assert.equal(checkDestination("192.168.1.1", 443, allow).allowed, false);
  assert.equal(checkDestination("bank.example", 443, allow).allowed, false);
});

test("private address guard blocks LAN, loopback and reserved ranges", () => {
  for (const ip of ["127.0.0.1", "10.1.2.3", "172.16.0.1", "172.31.255.255", "192.168.0.1", "169.254.169.254", "100.64.0.1", "0.0.0.0", "::1", "fe80::1", "fd12::1", "::ffff:192.168.1.1"]) {
    assert.equal(isPrivateAddress(ip), true, ip);
  }
  for (const ip of ["8.8.8.8", "172.32.0.1", "1.1.1.1", "2606:4700::1111"]) {
    assert.equal(isPrivateAddress(ip), false, ip);
  }
});

test("pricing math rounds in the sharer's favour", () => {
  assert.equal(costForBytes(MIB, 1_000_000n), 1_000_000n);
  assert.equal(costForBytes(1, 1_000_000n), 1n);
  assert.equal(costForBytes(0, 1_000_000n), 0n);
  assert.equal(bytesForBalance(3_000_000n, 3_000_000n), MIB);
});
