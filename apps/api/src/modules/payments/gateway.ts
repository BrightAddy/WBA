import { randomBytes } from "node:crypto";
import type { FastifyBaseLogger } from "fastify";
import type { Env } from "../../env.ts";

export const CURRENCY = "GHS";

export type InitializeInput = {
  reference: string;
  amountPesewas: number;
  currency: string;
  email: string;
  callbackUrl: string;
  metadata: Record<string, string>;
};

export type VerifyResult = {
  /** Paystack's own states, collapsed. Anything we don't model is "other". */
  status: "success" | "failed" | "abandoned" | "pending" | "other";
  reference: string;
  amountPesewas: number;
  currency: string;
  transactionId: string | null;
};

export type RefundInput = { reference: string; amountPesewas: number; currency: string; note: string };
export type RefundResult = { status: "pending" | "processed" | "failed"; providerRefundId: string | null };

/** What the payment service needs from a provider. Swappable for tests and local dev. */
export interface PaymentGateway {
  readonly name: string;
  initialize(input: InitializeInput): Promise<{ authorizationUrl: string }>;
  /** null = the provider has never heard of this reference. Throws when it can't be reached. */
  verify(reference: string): Promise<VerifyResult | null>;
  /** Asks the provider to return a charge to the customer. Throws if it wasn't accepted or can't be reached. */
  refund(input: RefundInput): Promise<RefundResult>;
}

export class PaystackGateway implements PaymentGateway {
  readonly name = "paystack";
  constructor(
    private readonly env: Pick<Env, "PAYSTACK_SECRET_KEY">,
    private readonly log: FastifyBaseLogger,
  ) {}

  private headers() {
    return { Authorization: `Bearer ${this.env.PAYSTACK_SECRET_KEY}`, "Content-Type": "application/json" };
  }

  async initialize(i: InitializeInput) {
    const res = await fetch("https://api.paystack.co/transaction/initialize", {
      method: "POST",
      headers: this.headers(),
      body: JSON.stringify({
        email: i.email,
        amount: i.amountPesewas,
        currency: i.currency,
        reference: i.reference,
        callback_url: i.callbackUrl,
        channels: ["mobile_money"],
        metadata: i.metadata,
      }),
      signal: AbortSignal.timeout(15_000),
    });
    const json = (await res.json().catch(() => null)) as { status?: boolean; message?: string; data?: { authorization_url?: string } } | null;
    if (!res.ok || !json?.status || !json.data?.authorization_url) {
      this.log.error({ status: res.status, message: json?.message, ref: i.reference }, "paystack initialize failed");
      throw new Error(`Paystack initialize failed (${res.status})`);
    }
    return { authorizationUrl: json.data.authorization_url };
  }

  async verify(reference: string): Promise<VerifyResult | null> {
    const res = await fetch(`https://api.paystack.co/transaction/verify/${encodeURIComponent(reference)}`, {
      headers: this.headers(),
      signal: AbortSignal.timeout(15_000),
    });
    const json = (await res.json().catch(() => null)) as {
      status?: boolean;
      message?: string;
      data?: { status?: string; reference?: string; amount?: number; currency?: string; id?: number };
    } | null;
    if (res.status === 404) return null;
    if (!res.ok || !json?.status || !json.data) {
      this.log.error({ status: res.status, message: json?.message, ref: reference }, "paystack verify failed");
      throw new Error(`Paystack verify failed (${res.status})`);
    }
    const d = json.data;
    const known = ["success", "failed", "abandoned", "pending"] as const;
    return {
      status: (known as readonly string[]).includes(d.status ?? "") ? (d.status as VerifyResult["status"]) : "other",
      reference: d.reference ?? reference,
      amountPesewas: Number(d.amount),
      currency: d.currency ?? "",
      transactionId: d.id != null ? String(d.id) : null,
    };
  }

  async refund(i: RefundInput): Promise<RefundResult> {
    const res = await fetch("https://api.paystack.co/refund", {
      method: "POST",
      headers: this.headers(),
      body: JSON.stringify({ transaction: i.reference, amount: i.amountPesewas, currency: i.currency, customer_note: i.note, merchant_note: i.note }),
      signal: AbortSignal.timeout(15_000),
    });
    const json = (await res.json().catch(() => null)) as { status?: boolean; message?: string; data?: { id?: number; status?: string } } | null;
    if (!res.ok || !json?.status) {
      this.log.error({ status: res.status, message: json?.message, ref: i.reference }, "paystack refund failed");
      throw new Error(`Paystack refund failed (${res.status}): ${json?.message ?? "no detail"}`);
    }
    const st = json.data?.status;
    return {
      // Paystack says "pending" or "processing" while it works; only "processed" is money delivered.
      status: st === "processed" ? "processed" : st === "failed" ? "failed" : "pending",
      providerRefundId: json.data?.id != null ? String(json.data.id) : null,
    };
  }
}

type Charge = { status: VerifyResult["status"]; amountPesewas: number; currency: string; transactionId: string; callbackUrl: string };

/** Tests and local dev: an in-memory provider whose charges the caller settles by hand. */
export class MemoryGateway implements PaymentGateway {
  readonly name = "paystack";
  readonly charges = new Map<string, Charge>();
  readonly initCalls: InitializeInput[] = [];
  failInitialize = false;
  failVerify = false;
  failRefund = false;
  /** What the provider says right after accepting a refund. */
  refundOutcome: RefundResult["status"] = "pending";
  readonly refundCalls: RefundInput[] = [];
  readonly refundedRefs = new Set<string>();
  protected n = 0;

  protected urlFor(reference: string) {
    return `https://checkout.test/${reference}`;
  }

  async initialize(i: InitializeInput) {
    if (this.failInitialize) throw new Error("provider down");
    this.initCalls.push(i);
    this.charges.set(i.reference, {
      status: "pending",
      amountPesewas: i.amountPesewas,
      currency: i.currency,
      transactionId: String(4_000_000_000 + ++this.n),
      callbackUrl: i.callbackUrl,
    });
    return { authorizationUrl: this.urlFor(i.reference) };
  }

  async verify(reference: string): Promise<VerifyResult | null> {
    if (this.failVerify) throw new Error("provider down");
    const c = this.charges.get(reference);
    if (!c) return null;
    return { status: c.status, reference, amountPesewas: c.amountPesewas, currency: c.currency, transactionId: c.transactionId };
  }

  async refund(i: RefundInput): Promise<RefundResult> {
    if (this.failRefund) throw new Error("provider down");
    const c = this.charges.get(i.reference);
    if (!c || c.status !== "success") throw new Error("Transaction not found or not successful");
    // Like Paystack: a charge can't be refunded beyond its amount, so a retry can never pay out twice.
    if (this.refundedRefs.has(i.reference)) throw new Error("Transaction has already been fully reversed");
    this.refundCalls.push(i);
    if (this.refundOutcome !== "failed") this.refundedRefs.add(i.reference);
    return { status: this.refundOutcome, providerRefundId: String(7_000 + this.refundCalls.length) };
  }

  /** Marks a charge as paid at the provider, optionally with a different amount or currency than was asked. */
  settle(reference: string, patch: Partial<Pick<Charge, "status" | "amountPesewas" | "currency">> = {}) {
    const c = this.charges.get(reference);
    if (!c) throw new Error(`no charge ${reference}`);
    Object.assign(c, { status: "success", ...patch });
    return c;
  }
}

/** Local dev without a Paystack key: pay from a stub page instead of MoMo. Never used in production. */
export class DevGateway extends MemoryGateway {
  constructor(private readonly apiBase: () => string) {
    super();
    this.refundOutcome = "processed"; // no webhook to wait for locally
  }
  protected override urlFor(reference: string) {
    return `${this.apiBase()}/api/dev/pay/${reference}`;
  }
}

/** Unguessable, and inside Paystack's allowed reference alphabet (letters, digits, - . =). */
export const newReference = () => `bv${randomBytes(12).toString("hex")}`;
