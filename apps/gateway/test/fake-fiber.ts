// In-memory stand-in for a set of Fiber nodes, for tests. It models the parts PerByte relies
// on: invoices with status, payments that settle (or fail) after a delay, and node identity.
// Real-node behaviour is covered by scripts/ against testnet; this keeps the suite fast and offline.
import crypto from "node:crypto";
import { toHex, hexToBigInt, FiberRpcError, type GetInvoiceResult, type Hash256, type Hex, type PaymentResult } from "@perbyte/fiber";

interface FakeInvoice {
  owner: string;
  amount: bigint;
  currency: string;
  status: "Open" | "Received" | "Paid" | "Expired" | "Cancelled";
  expiresAt: number;
  /** True when created with payment_hash (no preimage): paying moves to Received and holds Inflight. */
  hold: boolean;
  /** Like fnn: hash = sha256(preimage), learned by the payer when the invoice settles. */
  preimage: string | null;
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
      const inv = net.invoices.get(hash.toLowerCase());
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
      async newInvoice(p: { amount: Hex; currency: string; expiry?: Hex; payment_hash?: Hash256; payment_preimage?: Hash256 }) {
        const expiry = p.expiry ? Number(hexToBigInt(p.expiry)) : 3600;
        let hash: Hash256;
        let preimage: string | null = null;
        let hold = false;
        if (p.payment_hash && !p.payment_preimage) {
          hold = true;
          hash = p.payment_hash.toLowerCase() as Hash256;
        } else {
          const pre = p.payment_preimage
            ? Buffer.from(p.payment_preimage.replace(/^0x/, ""), "hex")
            : crypto.randomBytes(32);
          preimage = "0x" + pre.toString("hex");
          hash = ("0x" + crypto.createHash("sha256").update(pre).digest("hex")) as Hash256;
        }
        net.invoices.set(hash, { owner: name, amount: hexToBigInt(p.amount), currency: p.currency, status: "Open", expiresAt: Date.now() + expiry * 1000, hold, preimage });
        return { invoice_address: invoiceString(hash), invoice: { currency: p.currency, amount: p.amount, data: { timestamp: toHex(Date.now()), payment_hash: hash, attrs: [] } } } as never;
      },
      async parseInvoice(invoice: string) {
        const hash = hashOf(invoice);
        const inv = current(hash);
        return { currency: inv.currency, amount: toHex(inv.amount), data: { timestamp: "0x0", payment_hash: hash, attrs: [] } } as never;
      },
      async getInvoice(hash: Hash256): Promise<GetInvoiceResult> {
        const inv = current(hash);
        return { invoice_address: invoiceString(hash), invoice: {} as never, status: inv.status };
      },
      async settleInvoice(hash: Hash256, paymentPreimage: Hash256) {
        const key = hash.toLowerCase();
        const inv = current(key);
        if (inv.status !== "Received") throw new FiberRpcError(name, "settle_invoice", -32000, `invoice is ${inv.status}`, null);
        const computed = "0x" + crypto.createHash("sha256").update(Buffer.from(paymentPreimage.replace(/^0x/, ""), "hex")).digest("hex");
        if (computed !== key) throw new FiberRpcError(name, "settle_invoice", -32602, "preimage does not match payment_hash", null);
        inv.preimage = paymentPreimage.toLowerCase();
        inv.status = "Paid";
        if (net.payments.has(key)) net.payments.set(key, { status: "Success" });
        return null;
      },
      async cancelInvoice(hash: Hash256): Promise<GetInvoiceResult> {
        const key = hash.toLowerCase();
        const inv = current(key);
        if (inv.status === "Open" || inv.status === "Received") {
          const wasReceived = inv.status === "Received";
          inv.status = "Cancelled";
          if (wasReceived && net.payments.has(key)) net.payments.set(key, { status: "Failed", error: "invoice cancelled" });
        }
        return { invoice_address: invoiceString(key), invoice: {} as never, status: inv.status };
      },
      async sendPayment(p: { invoice?: string; hop_hints?: unknown[]; trampoline_hops?: string[] }): Promise<PaymentResult> {
        const hash = hashOf(p.invoice ?? "").toLowerCase() as Hash256;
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
          } else if (inv.hold) {
            if (inv.status === "Open") inv.status = "Received";
          } else {
            inv.status = "Paid";
            net.payments.set(hash, { status: "Success" });
          }
        }, net.latencyMs);
        return { payment_hash: hash, status: "Inflight", fee: "0x0", created_at: toHex(Date.now()), last_updated_at: toHex(Date.now()) };
      },
      async getPayment(hash: Hash256): Promise<PaymentResult> {
        const key = hash.toLowerCase();
        const pay = net.payments.get(key);
        if (!pay) throw new FiberRpcError(name, "get_payment", -32000, "payment not found", null);
        const preimage = pay.status === "Success" ? (net.invoices.get(key)?.preimage as Hash256 | null) ?? null : null;
        return { payment_hash: key as Hash256, payment_preimage: preimage, status: pay.status, failed_error: pay.error ?? null, fee: "0x0", created_at: "0x0", last_updated_at: "0x0" };
      },
    };
  }

  /** Pays an invoice from outside the system (a buyer's own wallet). Hold invoices move to Received / Inflight. */
  payExternal(invoice: string) {
    const key = ("0x" + invoice.slice(9)).toLowerCase();
    const inv = this.invoices.get(key);
    if (!inv || inv.status !== "Open") throw new Error("cannot pay");
    if (inv.hold) {
      inv.status = "Received";
      this.payments.set(key, { status: "Inflight" });
    } else {
      inv.status = "Paid";
    }
  }
}
