import { test } from "node:test";
import assert from "node:assert/strict";
import {
  FiberClient,
  FiberRpcError,
  FiberTransportError,
  bytesToHex,
  ckbToShannons,
  formatCkb,
  hexToBigInt,
  hexToBytes,
  hexToNumber,
  hexToUtf8,
  peerIdFromPubkey,
  toHex,
  uintToFixedHex,
  utf8ToHex,
  waitFor,
  WaitTimeoutError,
} from "../src/index.ts";

test("toHex / hexToBigInt round-trip and fnn encoding", () => {
  assert.equal(toHex(0), "0x0");
  assert.equal(toHex(1_000_000), "0xf4240");
  assert.equal(toHex(10_000_000_000n), "0x2540be400");
  assert.equal(hexToBigInt("0x2540be400"), 10_000_000_000n);
  assert.equal(hexToNumber("0xf4240"), 1_000_000);
  assert.throws(() => toHex(-1), RangeError);
  assert.throws(() => toHex(1.5), RangeError);
  assert.throws(() => hexToBigInt("12"), TypeError);
  assert.throws(() => hexToNumber("0xffffffffffffffffff"), RangeError);
});

test("byte helpers reject odd-length hex like fnn does", () => {
  assert.deepEqual(hexToBytes("0x0102ff"), new Uint8Array([1, 2, 255]));
  assert.equal(bytesToHex(new Uint8Array([0, 15, 255])), "0x000fff");
  assert.throws(() => hexToBytes("0x1"), TypeError);
  assert.equal(hexToUtf8(utf8ToHex("sess=ab;seq=7")), "sess=ab;seq=7");
});

test("uintToFixedHex produces whole-byte custom record values", () => {
  assert.equal(uintToFixedHex(1), "0x0000000000000001");
  assert.equal(uintToFixedHex(1_048_576), "0x0000000000100000");
  assert.equal(uintToFixedHex(255, 1), "0xff");
  assert.throws(() => uintToFixedHex(256, 1), RangeError);
});

test("CKB unit conversion", () => {
  assert.equal(ckbToShannons("1"), 100_000_000n);
  assert.equal(ckbToShannons("0.01"), 1_000_000n);
  assert.equal(ckbToShannons(1000), 100_000_000_000n);
  assert.equal(formatCkb(150_000_000n), "1.5");
  assert.equal(formatCkb(1_000_000n), "0.01");
  assert.equal(formatCkb(123_456_789n, 2), "1.23");
  assert.equal(formatCkb(0n), "0");
  assert.throws(() => ckbToShannons("1.123456789"), TypeError);
});

test("peerIdFromPubkey matches the PeerId fnn logged for a known node", async () => {
  // From the hub node's log line "Started listening tentacle on .../p2p/QmQs6B7w..." during the spike.
  assert.equal(
    await peerIdFromPubkey("023cea46406315db83b0f956f89bf1fbd147e74b58592ebadac85e05f6d8e497fb"),
    "QmQs6B7wPn9f6z63nfx31oX5Rq476XKMWxm591LguHkDev",
  );
  await assert.rejects(peerIdFromPubkey("0x1234"), TypeError);
});

function fakeFetch(handler: (body: any) => { status?: number; body: string } | Promise<never>): typeof fetch {
  return (async (_url: unknown, init?: RequestInit) => {
    const r = await handler(JSON.parse(String(init?.body)));
    return new Response(r.body, { status: r.status ?? 200 });
  }) as typeof fetch;
}

test("FiberClient sends JSON-RPC 2.0 with params wrapped in an array", async () => {
  const seen: any[] = [];
  const client = new FiberClient({
    url: "http://node",
    name: "test",
    fetch: fakeFetch((body) => { seen.push(body); return { body: JSON.stringify({ jsonrpc: "2.0", id: body.id, result: { channels: [] } }) }; }),
  });
  assert.deepEqual(await client.listChannels({ include_closed: true }), []);
  await client.call("node_info").catch(() => {});
  assert.equal(seen[0].jsonrpc, "2.0");
  assert.equal(seen[0].method, "list_channels");
  assert.deepEqual(seen[0].params, [{ include_closed: true }]);
  assert.deepEqual(seen[1].params, []);
  assert.notEqual(seen[0].id, seen[1].id);
});

test("FiberClient maps RPC errors to FiberRpcError with helpers", async () => {
  const client = new FiberClient({
    url: "http://node",
    name: "gateway",
    fetch: fakeFetch((body) => ({
      body: JSON.stringify({ jsonrpc: "2.0", id: body.id, error: { code: -32000, message: "Send payment error: Failed to build route, PathFind error: no path found" } }),
    })),
  });
  const err = await client.sendPayment({ invoice: "fibt1..." }).catch((e) => e);
  assert.ok(err instanceof FiberRpcError);
  assert.equal(err.code, -32000);
  assert.equal(err.method, "send_payment");
  assert.ok(err.isNoRoute);
  assert.match(err.message, /^gateway\.send_payment:/);
});

test("FiberClient reports transport failures and non-JSON bodies", async () => {
  const down = new FiberClient({ url: "http://node", fetch: (async () => { throw new TypeError("fetch failed"); }) as typeof fetch });
  assert.ok((await down.nodeInfo().catch((e) => e)) instanceof FiberTransportError);
  const html = new FiberClient({ url: "http://node", fetch: fakeFetch(() => ({ status: 502, body: "<html>bad gateway</html>" })) });
  const err = await html.nodeInfo().catch((e) => e);
  assert.ok(err instanceof FiberTransportError);
  assert.match(err.message, /HTTP 502/);
});

test("waitFor resolves on truthy probe and times out otherwise", async () => {
  let n = 0;
  assert.equal(await waitFor(async () => (++n >= 3 ? "ok" : null), { intervalMs: 1 }), "ok");
  await assert.rejects(waitFor(async () => null, { intervalMs: 5, timeoutMs: 20, label: "never" }), WaitTimeoutError);
});
