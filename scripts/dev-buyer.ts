// Local development helper: creates an approved test buyer on a running gateway and tops up
// its balance by paying the top-up invoice from the "wallet" Fiber node (wallet → hub → gateway).
//
//   npm run dev:buyer -- [--topup 200] [--pattern example.com --pattern *.example.org]
//
// Credentials are written to data/dev-buyer.json (gitignored), never printed.
import fs from "node:fs";
import path from "node:path";
import { parseArgs } from "node:util";
import { FiberClient, ckbToShannons, formatCkb, waitForPayment } from "@perbyte/fiber";
import { rpcUrl } from "./topology.ts";

const { values } = parseArgs({
  options: {
    gateway: { type: "string", default: process.env.PERBYTE_GATEWAY_URL ?? "http://127.0.0.1:8080" },
    admin: { type: "string", default: process.env.PERBYTE_ADMIN_TOKEN },
    topup: { type: "string", default: "200" },
    pattern: { type: "string", multiple: true, default: ["example.com", "speed.cloudflare.com", "*.wikipedia.org", "httpbin.org"] },
    new: { type: "boolean", default: false },
  },
});

const FILE = path.resolve("data/dev-buyer.json");
const gw = values.gateway!.replace(/\/$/, "");

async function call(method: string, p: string, body?: unknown, auth?: string) {
  const res = await fetch(gw + p, {
    method,
    headers: { "Content-Type": "application/json", ...(auth ? { Authorization: `Bearer ${auth}` } : {}) },
    body: body === undefined ? undefined : JSON.stringify(body),
  });
  const json = (await res.json().catch(() => ({}))) as any;
  if (!res.ok) throw new Error(`${method} ${p} → ${res.status} ${JSON.stringify(json)}`);
  return json;
}

let creds: { buyerId: string; apiKey: string } | null = !values.new && fs.existsSync(FILE) ? JSON.parse(fs.readFileSync(FILE, "utf8")) : null;
if (creds) {
  try {
    await call("GET", "/api/buyer/me", undefined, creds.apiKey);
  } catch {
    creds = null; // gateway database was reset
  }
}
if (!creds) {
  const signup = await call("POST", "/api/buyers", {
    company: "Dev Test Buyer",
    website: "https://buyer.example",
    contactName: "Local Developer",
    contactEmail: "dev@buyer.example",
    country: "SG",
    category: "ad_verification",
    useCase: "Local development buyer used to exercise the PerByte gateway end to end.",
    patterns: values.pattern,
  });
  const review = await call("POST", `/api/admin/buyers/${signup.id}/review`, { status: "approved", note: "dev helper" }, values.admin);
  creds = { buyerId: signup.id, apiKey: review.apiKey };
  fs.mkdirSync(path.dirname(FILE), { recursive: true });
  fs.writeFileSync(FILE, JSON.stringify(creds, null, 2) + "\n", { mode: 0o600 });
  console.log(`created and approved buyer ${signup.id}; credentials in ${path.relative(process.cwd(), FILE)}`);
}

const amount = ckbToShannons(values.topup!);
if (amount > 0n) {
  const topup = await call("POST", "/api/buyer/topups", { amount: amount.toString() }, creds.apiKey);
  const wallet = new FiberClient({ url: rpcUrl("wallet"), name: "wallet" });
  const t0 = Date.now();
  const sent = await wallet.sendPayment({ invoice: topup.invoice });
  const done = await waitForPayment(wallet, sent.payment_hash, { timeoutMs: 60_000 });
  if (done.status !== "Success") throw new Error(`top-up payment failed: ${done.failed_error}`);
  console.log(`paid ${formatCkb(amount)} CKB top-up from the wallet node in ${Date.now() - t0} ms`);
  for (let i = 0; i < 30; i++) {
    const me = await call("GET", "/api/buyer/me", undefined, creds.apiKey);
    if (BigInt(me.balance) >= amount) {
      console.log(`buyer balance: ${formatCkb(BigInt(me.balance))} CKB`);
      break;
    }
    await new Promise((r) => setTimeout(r, 1000));
  }
}
const me = await call("GET", "/api/buyer/me", undefined, creds.apiKey);
console.log(`proxy: http://${me.proxy.host}:${me.proxy.port}  (user "buyer" or "buyer-country-ng", password = apiKey from ${path.relative(process.cwd(), FILE)})`);
console.log(`allowlist: ${me.allowlist.approved.join(", ")}`);
