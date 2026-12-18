// In-memory stand-in for a set of Fiber nodes, for tests. It models the parts PerByte relies
// on: invoices with status, payments that settle (or fail) after a delay, and node identity.
// Real-node behaviour is covered by scripts/ against testnet; this keeps the suite fast and offline.
import crypto from "node:crypto";
import { toHex, hexToBigInt, FiberRpcError, type Hash256, type Hex } from "@perbyte/fiber";

interface FakeInvoice {
  owner: string;
  amount: bigint;
  currency: string;
  status: "Open" | "Paid" | "Expired" | "Cancelled";
  expiresAt: number;
  /** Like fnn: hash = sha256(preimage), and a payer learns the preimage when the payment settles. */
  preimage: string;
}

export class FakeFiberNetwork {
  readonly invoices = new Map<string, FakeInvoice>();
  readonly payments = new Map<string, { status: "Inflight" | "Success" | "Failed"; error?: string }>();
  /** When true, every payment fails (simulates a payer that stopped paying / no route). */
  failPayments = false;
  /** The next N send_payment calls fail the way fnn does before it knows a route (an RPC error). */
  noRouteRpcErrors = 0;
  /** fnn's stale route history: every payment by hop hint fails to find a path (trampolines still work). */
  hintPathBlocked = false;
  /** How each send_payment was routed. */
  readonly routes: ("plain" | "hint" | "trampoline")[] = [];
  /** Simulated payment settlement time. */
  latencyMs = 5;

  node(name: string, pubkey = "02" + crypto.createHash("sha256").update(name).digest("hex")) {
    const net = this;
    const invoiceString = (hash: string) => `fibt1fake${hash.slice(2)}`;
    const hashOf = (invoice: string): Hash256 => {
      if (!invoice.startsWith("fibt1fake")) throw new FiberRpcError(name, "parse_invoice", -32602, "invalid invoice", null);
      return ("0x" + invoice.slice(9)) as Hash256;
    };
    const current = (hash: string) => {
      const inv = net.invoices.get(hash);
      if (!inv) throw new FiberRpcError(name, "get_invoice", -32000, "invoice not found", null);
      if (inv.status === "Open" && Date.now() > inv.expiresAt) inv.status = "Expired";
      return inv;
    };
    return {
      pubkey,
      async nodeInfo() {
        return { version: "fake", pubkey, channel_count: "0x1", peers_count: "0x1" } as never;
      },
      async listChannels() {
        return [];
      },
      async newInvoice(p: { amount: Hex; currency: string; expiry?: Hex }) {
        const preimage = crypto.randomBytes(32);
        const hash = ("0x" + crypto.createHash("sha256").update(preimage).digest("hex")) as Hash256;
        const expiry = p.expiry ? Number(hexToBigInt(p.expiry)) : 3600;
        net.invoices.set(hash, { owner: name, amount: hexToBigInt(p.amount), currency: p.currency, status: "Open", expiresAt: Date.now() + expiry * 1000, preimage: "0x" + preimage.toString("hex") });
        return { invoice_address: invoiceString(hash), invoice: { currency: p.currency, amount: p.amount, data: { timestamp: toHex(Date.now()), payment_hash: hash, attrs: [] } } } as never;
      },
      async parseInvoice(invoice: string) {
        const hash = hashOf(invoice);
        const inv = current(hash);
        return { currency: inv.currency, amount: toHex(inv.amount), data: { timestamp: "0x0", payment_hash: hash, attrs: [] } } as never;
      },
      async getInvoice(hash: Hash256) {
        const inv = current(hash);
        return { invoice_address: invoiceString(hash), invoice: {} as never, status: inv.status } as never;
      },
      async cancelInvoice(hash: Hash256) {
        const inv = current(hash);
        if (inv.status === "Open") inv.status = "Cancelled";
        return {} as never;
      },
      async sendPayment(p: { invoice?: string; hop_hints?: unknown[]; trampoline_hops?: string[] }) {
        const hash = hashOf(p.invoice ?? "");
        const inv = current(hash);
        if (inv.status !== "Open") throw new FiberRpcError(name, "send_payment", -32000, `invoice is ${inv.status}`, null);
        const route = p.trampoline_hops?.length ? "trampoline" : p.hop_hints?.length ? "hint" : "plain";
        net.routes.push(route);
        if (route === "hint" && net.hintPathBlocked) {
          throw new FiberRpcError(name, "send_payment", -32000, "Send payment error: Failed to build route, PathFind error: no path found", null);
        }
        if (net.noRouteRpcErrors > 0) {
          net.noRouteRpcErrors -= 1;
          throw new FiberRpcError(name, "send_payment", -32000, "Send payment error: Failed to build route, PathFind error: no path found", null);
        }
        net.payments.set(hash, { status: "Inflight" });
        setTimeout(() => {
          if (net.failPayments) {
            net.payments.set(hash, { status: "Failed", error: "no path found" });
          } else {
            inv.status = "Paid";
            net.payments.set(hash, { status: "Success" });
          }
        }, net.latencyMs);
        return { payment_hash: hash, status: "Inflight", fee: "0x0", created_at: toHex(Date.now()), last_updated_at: toHex(Date.now()) } as never;
      },
      async getPayment(hash: Hash256) {
        const pay = net.payments.get(hash);
        if (!pay) throw new FiberRpcError(name, "get_payment", -32000, "payment not found", null);
        const preimage = pay.status === "Success" ? net.invoices.get(hash)?.preimage ?? null : null;
        return { payment_hash: hash, payment_preimage: preimage, status: pay.status, failed_error: pay.error ?? null, fee: "0x0", created_at: "0x0", last_updated_at: "0x0" } as never;
      },
    };
  }

  /** Pays an invoice from outside the system (a buyer's own wallet). */
  payExternal(invoice: string) {
    const inv = this.invoices.get("0x" + invoice.slice(9));
    if (!inv || inv.status !== "Open") throw new Error("cannot pay");
    inv.status = "Paid";
  }
}
