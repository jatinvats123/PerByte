// Checks PerByte's public ledger against the chain, trusting neither the gateway nor this repo:
//   1. every receipt: sha256(preimage) = payment hash, and the totals add up;
//   2. every receipt-root anchor: the CKB transaction's cell holds the root recomputed here;
//   3. every stream routed under a sharer's rulebook cell: the cell is on chain, names that sharer's
//      node, and the stream kept to it (use allowed, inside sharing hours, daily cap not reached).
//
//   npm run verify -- --gateway https://<domain> [--ckb <rpc>]
import fs from "node:fs";
import { parseArgs } from "node:util";
import { fileURLToPath } from "node:url";
import { ccc } from "@ckb-ccc/core";
import {
  decodeAnchor, decodeRulebook, localDayStart, nodeIdOf, preimageMatches, rulebookRefusal, summarize, utcDay, utcDayStart,
  type Receipt, type Rulebook,
} from "@perbyte/protocol";

export interface VerifyDeps {
  getJson: (path: string) => Promise<any>;
  /** Outputs of a committed transaction (null if unknown or not committed). */
  txOutputs: (txHash: string) => Promise<{ lockArgs: string; data: string }[] | null>;
  log?: (line: string) => void;
}

export interface VerifyReport {
  receipts: { total: number; ok: number; bad: string[]; amount: bigint; totalsMatch: boolean };
  anchors: { total: number; ok: number; bad: string[]; operators: string[] };
  streams: { total: number; underRulebook: number; ok: number; bad: string[] };
  ok: boolean;
}

async function all<T>(deps: VerifyDeps, path: string, key: string): Promise<T[]> {
  const out: T[] = [];
  let next: string | null = null;
  do {
    const sep = path.includes("?") ? "&" : "?";
    const j: any = await deps.getJson(`${path}${next ? `${sep}after=${encodeURIComponent(next)}` : ""}`);
    out.push(...(j[key] as T[]));
    next = j.next;
  } while (next);
  return out;
}

export async function runVerify(deps: VerifyDeps): Promise<VerifyReport> {
  const log = deps.log ?? (() => {});
  const live = await deps.getJson("/api/live");
  const upTo: number = live.totals.last ?? 0;

  // 1. Receipts
  const receipts = (await all<any>(deps, `/api/live/receipts?limit=5000${upTo ? `&upTo=${upTo}` : ""}`, "receipts"))
    .map((r): Receipt & { country: string | null } => ({ paymentHash: r.paymentHash, preimage: r.preimage, amount: r.amount, sharer: r.sharer, settledAt: r.settledAt, country: r.country }));
  const badReceipts = receipts.filter((r) => !preimageMatches(r.preimage, r.paymentHash)).map((r) => r.paymentHash);
  const amount = receipts.reduce((n, r) => n + BigInt(r.amount), 0n);
  const totalsMatch = receipts.length === live.totals.receipts && amount.toString() === live.totals.amount;
  log(`receipts   ${receipts.length - badReceipts.length} of ${receipts.length} preimages hash to their payment hash; totals ${totalsMatch ? "match" : `DO NOT match (${receipts.length} / ${amount} vs ${live.totals.receipts} / ${live.totals.amount})`}`);

  // 2. Anchors
  const anchors: any[] = (live.anchors as any[]).filter((a) => a.txHash && a.status !== "failed");
  const badAnchors: string[] = [];
  const operators = new Set<string>();
  for (const a of anchors) {
    const outs = await deps.txOutputs(a.txHash);
    const cell = outs?.map((o) => ({ o, d: decodeAnchor(o.data) })).find((x) => x.d);
    if (!outs || !cell?.d) { badAnchors.push(`${a.txHash}: ${outs ? "no anchor cell in tx" : "tx not on chain (yet)"}`); continue; }
    operators.add(cell.o.lockArgs);
    const dayReceipts = receipts.filter((r) => utcDay(r.settledAt) === a.day && r.settledAt <= a.upTo);
    const mine = summarize(a.day, a.upTo, dayReceipts);
    const chain = cell.d;
    if (chain.day !== a.day || chain.upTo !== a.upTo || chain.root !== mine.root || chain.count !== mine.count || chain.total !== mine.total) {
      badAnchors.push(`${a.txHash}: chain has ${chain.count} receipts / root ${chain.root.slice(0, 14)}…, recomputed ${mine.count} / ${mine.root.slice(0, 14)}…`);
    }
  }
  log(`anchors    ${anchors.length - badAnchors.length} of ${anchors.length} receipt roots on CKB match the receipts${operators.size ? ` (operator lock ${[...operators].map((x) => x.slice(0, 12) + "…").join(", ")})` : ""}`);

  // 3. Streams vs rulebooks
  const streams = await all<any>(deps, "/api/live/streams?limit=5000", "streams");
  const recorded = new Map<string, { lockArgs: string }>(((await deps.getJson("/api/live/rulebooks")).rulebooks as any[]).map((r) => [r.outPoint, { lockArgs: r.lockArgs }]));
  const cells = new Map<string, { rules: Rulebook | null; lockArgs: string } | null>();
  const cellAt = async (outPoint: string) => {
    if (!cells.has(outPoint)) {
      const [hash, idx] = outPoint.split(":");
      const outs = await deps.txOutputs(hash!);
      const o = outs?.[Number(idx)];
      cells.set(outPoint, o ? { rules: decodeRulebook(o.data), lockArgs: o.lockArgs } : null);
    }
    return cells.get(outPoint)!;
  };
  const governed = streams.filter((s) => s.rulebook);
  const badStreams: string[] = [];
  for (const s of governed) {
    const cell = await cellAt(s.rulebook);
    if (!cell || !cell.rules) { badStreams.push(`stream ${s.id}: rulebook ${s.rulebook} is not a rulebook cell on chain`); continue; }
    if (cell.rules.nodeId.toLowerCase() !== nodeIdOf(s.sharer).toLowerCase()) { badStreams.push(`stream ${s.id}: rulebook names another node`); continue; }
    const rec = recorded.get(s.rulebook);
    if (rec && rec.lockArgs.toLowerCase() !== cell.lockArgs.toLowerCase()) { badStreams.push(`stream ${s.id}: rulebook lock differs from the one the gateway recorded`); continue; }
    const dayStart = localDayStart(s.openedAt, cell.rules.utcOffsetMin);
    const used = streams.filter((o) => o.sharer === s.sharer && o.openedAt >= dayStart && o.closedAt !== null && o.closedAt <= s.openedAt && o.id !== s.id).reduce((n, o) => n + o.bytes, 0);
    const refusal = rulebookRefusal(cell.rules, { category: s.category, at: s.openedAt, usedTodayBytes: used });
    if (refusal) badStreams.push(`stream ${s.id}: broke the sharer's rulebook (${refusal})`);
  }
  log(`streams    ${governed.length - badStreams.length} of ${governed.length} streams under on-chain rulebooks kept to them (${streams.length} streams in all)`);

  const report: VerifyReport = {
    receipts: { total: receipts.length, ok: receipts.length - badReceipts.length, bad: badReceipts, amount, totalsMatch },
    anchors: { total: anchors.length, ok: anchors.length - badAnchors.length, bad: badAnchors, operators: [...operators] },
    streams: { total: streams.length, underRulebook: governed.length, ok: governed.length - badStreams.length, bad: badStreams },
    ok: badReceipts.length === 0 && totalsMatch && badAnchors.length === 0 && badStreams.length === 0,
  };
  for (const line of [...badReceipts.slice(0, 10).map((h) => `bad preimage: ${h}`), ...badAnchors.slice(0, 10), ...badStreams.slice(0, 10)]) log(`  ✗ ${line}`);
  return report;
}

/** Outputs of a committed tx from a CKB node via CCC. */
export function chainOutputs(client: ccc.Client) {
  return async (txHash: string) => {
    const res = await client.getTransaction(txHash);
    if (!res || res.status !== "committed") return null;
    return res.transaction.outputs.map((o, i) => ({ lockArgs: o.lock.args, data: res.transaction.outputsData[i] ?? "0x" }));
  };
}

if (process.argv[1] && fileURLToPath(import.meta.url) === fs.realpathSync(process.argv[1])) {
  const { values: a } = parseArgs({ options: { gateway: { type: "string" }, ckb: { type: "string" } } });
  let base = a.gateway ?? process.env.PERBYTE_VERIFY_URL;
  if (!base && fs.existsSync("data/deploy.json")) base = `https://${JSON.parse(fs.readFileSync("data/deploy.json", "utf8")).domain}`;
  if (!base) { console.error("usage: npm run verify -- --gateway https://<domain>"); process.exit(2); }
  base = base.replace(/\/$/, "");
  const client = a.ckb ? new ccc.ClientPublicTestnet({ url: a.ckb }) : new ccc.ClientPublicTestnet();
  console.log(`verifying ${base} against CKB testnet\n`);
  const report = await runVerify({
    getJson: async (p) => { const r = await fetch(base + p); if (!r.ok) throw new Error(`${p}: HTTP ${r.status}`); return r.json(); },
    txOutputs: chainOutputs(client),
    log: (l) => console.log(l),
  });
  const ckb = (Number(report.receipts.amount) / 1e8).toFixed(4);
  console.log(`\n${report.ok ? "✓" : "✗"} ${report.receipts.ok.toLocaleString()} of ${report.receipts.total.toLocaleString()} receipts verified (${ckb} CKB) · ${report.anchors.ok} of ${report.anchors.total} anchors match CKB · ${report.streams.ok} of ${report.streams.underRulebook} rule-governed streams compliant`);
  process.exit(report.ok ? 0 : 1);
}
