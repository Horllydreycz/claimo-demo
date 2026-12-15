import { randomBytes } from 'node:crypto';
import { sha256Hex } from './crypto.ts';

export type InvoiceStatus = 'Open' | 'Received' | 'Paid' | 'Cancelled' | 'Expired';
export type PayState = 'pending' | 'success' | 'failed';

export interface NewInvoiceArgs {
  amountShannons: number;
  paymentHash: string; // hex, no 0x. Supplying the hash makes this a hold invoice.
  description: string;
  expirySeconds: number;
}

/** The small slice of a Fiber node that Claimo needs. */
export interface FiberClient {
  newInvoice(args: NewInvoiceArgs): Promise<{ invoice: string }>;
  getInvoiceStatus(paymentHash: string): Promise<InvoiceStatus>;
  settleInvoice(paymentHash: string, preimage: string): Promise<void>;
  cancelInvoice(paymentHash: string): Promise<void>;
  payInvoice(invoice: string): Promise<{ paymentHash: string }>;
  getPaymentStatus(paymentHash: string): Promise<PayState>;
  nodeInfo(): Promise<Record<string, unknown>>;
}

const strip0x = (h: string): string => h.replace(/^0x/i, '').toLowerCase();
const hexAmount = (n: number): string => '0x' + BigInt(Math.round(n)).toString(16);

/* ------------------------------------------------------------------ */
/* Real client: Fiber JSON-RPC. Method names follow the Fiber RPC docs. */
/* ------------------------------------------------------------------ */

export class RealFiber implements FiberClient {
  url: string;
  auth: string;
  currency: string;
  constructor(url: string, auth: string, currency: string) {
    this.url = url;
    this.auth = auth;
    this.currency = currency;
  }

  async rpc<T = any>(method: string, params: Record<string, unknown> = {}): Promise<T> {
    const res = await fetch(this.url, {
      method: 'POST',
      headers: {
        'content-type': 'application/json',
        ...(this.auth ? { authorization: `Bearer ${this.auth}` } : {}),
      },
      body: JSON.stringify({ jsonrpc: '2.0', id: 1, method, params: [params] }),
      signal: AbortSignal.timeout(15_000),
    });
    const json = (await res.json()) as { result?: T; error?: { code: number; message: string } };
    if (json.error) throw new Error(`Fiber RPC ${method}: ${json.error.message}`);
    return json.result as T;
  }

  async newInvoice(a: NewInvoiceArgs) {
    // hash_algorithm sha256 so that payment_hash = sha256(preimage). [VERIFY enum spelling on your node version]
    const r = await this.rpc<{ invoice_address: string }>('new_invoice', {
      amount: hexAmount(a.amountShannons),
      currency: this.currency,
      description: a.description,
      payment_hash: '0x' + a.paymentHash,
      hash_algorithm: 'sha256',
      expiry: '0x' + Math.round(a.expirySeconds).toString(16),
    });
    return { invoice: r.invoice_address };
  }

  async getInvoiceStatus(h: string): Promise<InvoiceStatus> {
    const r = await this.rpc<{ status: InvoiceStatus }>('get_invoice', { payment_hash: '0x' + h });
    return r.status;
  }

  async settleInvoice(h: string, preimage: string): Promise<void> {
    await this.rpc('settle_invoice', { payment_hash: '0x' + h, payment_preimage: '0x' + preimage });
  }

  async cancelInvoice(h: string): Promise<void> {
    await this.rpc('cancel_invoice', { payment_hash: '0x' + h });
  }

  async payInvoice(invoice: string) {
    const r = await this.rpc<{ payment_hash: string }>('send_payment', { invoice });
    return { paymentHash: strip0x(r.payment_hash) };
  }

  async getPaymentStatus(h: string): Promise<PayState> {
    const r = await this.rpc<{ status: string }>('get_payment', { payment_hash: '0x' + h });
    if (r.status === 'Success') return 'success';
    if (r.status === 'Failed') return 'failed';
    return 'pending';
  }

  async nodeInfo() {
    return this.rpc<Record<string, unknown>>('node_info', {});
  }
}

/* ------------------------------------------------------------------ */
/* Mock network: lets the whole app run with no nodes (demo / tests).  */
/* ------------------------------------------------------------------ */

interface MockInvoice { amount: number; status: InvoiceStatus; paidAt: number | null; invoice: string }

export class MockNetwork {
  invoices = new Map<string, MockInvoice>();
  byInvoice = new Map<string, string>();
  payments = new Map<string, { createdAt: number; fail: boolean }>();
  latencyMs: number;
  failNext = false;
  now: () => number;
  constructor(latencyMs = 1500, now: () => number = Date.now) {
    this.latencyMs = latencyMs;
    this.now = now;
  }
  receiver(): FiberClient { return new MockNode(this, 'receiver'); }
  sender(): FiberClient { return new MockNode(this, 'sender'); }
}

class MockNode implements FiberClient {
  net: MockNetwork;
  role: string;
  constructor(net: MockNetwork, role: string) {
    this.net = net;
    this.role = role;
  }

  async newInvoice(a: NewInvoiceArgs) {
    const invoice = 'fibt1mock' + a.paymentHash.slice(0, 40) + randomBytes(4).toString('hex');
    this.net.invoices.set(a.paymentHash, { amount: a.amountShannons, status: 'Open', paidAt: null, invoice });
    this.net.byInvoice.set(invoice, a.paymentHash);
    return { invoice };
  }

  async getInvoiceStatus(h: string): Promise<InvoiceStatus> {
    const inv = this.net.invoices.get(h);
    if (!inv) throw new Error('mock: unknown invoice');
    const p = this.net.payments.get(h);
    if (inv.status === 'Open' && p && !p.fail && this.net.now() - p.createdAt >= this.net.latencyMs) inv.status = 'Received';
    return inv.status;
  }

  async settleInvoice(h: string, preimage: string) {
    const inv = this.net.invoices.get(h);
    if (!inv) throw new Error('mock: unknown invoice');
    if (sha256Hex(Buffer.from(preimage, 'hex')) !== h) throw new Error('mock: preimage does not match');
    if ((await this.getInvoiceStatus(h)) !== 'Received' && inv.status !== 'Paid') throw new Error('mock: invoice not received');
    inv.status = 'Paid';
  }

  async cancelInvoice(h: string) {
    const inv = this.net.invoices.get(h);
    if (!inv) throw new Error('mock: unknown invoice');
    if (inv.status === 'Paid' || inv.status === 'Cancelled') throw new Error('mock: cannot cancel');
    inv.status = 'Cancelled';
  }

  async payInvoice(invoice: string) {
    const h = this.net.byInvoice.get(invoice);
    if (!h) throw new Error('mock: unknown invoice');
    const fail = this.net.failNext;
    this.net.failNext = false;
    this.net.payments.set(h, { createdAt: this.net.now(), fail });
    return { paymentHash: h };
  }

  async getPaymentStatus(h: string): Promise<PayState> {
    const p = this.net.payments.get(h);
    if (!p) return 'pending';
    if (p.fail) return 'failed';
    return this.net.now() - p.createdAt >= this.net.latencyMs ? 'success' : 'pending';
  }

  async nodeInfo() {
    return { mock: true, role: this.role };
  }
}
