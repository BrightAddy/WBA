import { createHmac } from "node:crypto";
import { and, eq, isNull, sql } from "drizzle-orm";
import type { FastifyBaseLogger } from "fastify";
import type { Db } from "../../db/client.ts";
import { auditLog, orderEvents, orderItems, orders, paymentEvents, sellers } from "../../db/schema.ts";
import { safeEqual } from "../../lib/crypto.ts";
import { AppError, conflict } from "../../lib/errors.ts";
import type { OrderNotifier } from "../../lib/whatsapp.ts";
import type { OrderNotices } from "../orders/notices.ts";
import { retakeStock } from "../orders/stock.ts";
import { CURRENCY, newReference, type PaymentGateway, type VerifyResult } from "./gateway.ts";

/** Dev-only signing secret, used when no Paystack key is set. Production refuses to boot without a real key. */
export const DEV_WEBHOOK_SECRET = "dev-paystack-secret";

export type PayStatus = "pending" | "paid" | "cancelled";
export type SettleOutcome = "paid" | "late_paid" | "needs_refund" | "rejected_mismatch" | "unknown_reference" | "duplicate";

type Evidence = {
  reference: string;
  source: "webhook" | "verify";
  /** What the provider's own verify call says. This, not the webhook body, is what we trust. */
  verified: VerifyResult;
  /** What the webhook body claimed, when it was one. Must agree with the order too. */
  claimed?: { amountPesewas: number; currency: string };
  payload?: unknown;
};

export const paystackSignature = (secret: string, raw: Buffer | string) => createHmac("sha512", secret).update(raw).digest("hex");

export function validPaystackSignature(secret: string, raw: Buffer, header: string | undefined): boolean {
  if (!secret || !header) return false;
  return safeEqual(paystackSignature(secret, raw), header.toLowerCase());
}

export function createPaymentsService({
  db,
  gateway,
  sellerNotifier,
  notices,
  log,
  webhookSecret,
  publicBase,
  onRefundEvent,
}: {
  db: Db;
  gateway: PaymentGateway;
  sellerNotifier: OrderNotifier;
  notices: OrderNotices;
  log: FastifyBaseLogger;
  webhookSecret: string;
  /** Origin the customer returns to after paying. */
  publicBase: string;
  /** Receives refund.* webhooks after their signature has been checked. */
  onRefundEvent?: (event: string, data: Record<string, unknown>) => Promise<unknown>;
}) {
  const payerEmail = (phone: string) => {
    // Paystack insists on an email and we only have a phone: a deterministic, non-routable stand-in.
    const host = new URL(publicBase).hostname;
    return `${phone.replace(/\D/g, "")}@pay.${host.includes(".") ? host : "example.com"}`;
  };

  async function orderFor(slug: string, code: string) {
    const [row] = await db
      .select({ o: orders, s: sellers })
      .from(orders)
      .innerJoin(sellers, eq(orders.sellerId, sellers.id))
      .where(and(sql`lower(${sellers.slug}) = ${slug.toLowerCase()}`, eq(orders.code, code.toUpperCase())));
    if (!row) throw new AppError(404, "not_found", "That order doesn't exist.");
    return row;
  }

  /** Starts (or resumes) MoMo checkout for an unpaid order. Same order, same link. */
  async function start(slug: string, code: string): Promise<{ authorizationUrl: string; reference: string }> {
    const { o } = await orderFor(slug, code);
    if (o.status !== "pending_payment") {
      throw conflict(o.status === "cancelled" ? "order_cancelled" : "already_paid", o.status === "cancelled" ? "This order was cancelled." : "This order is already paid.");
    }
    if (o.expiresAt && o.expiresAt.getTime() <= Date.now()) throw conflict("order_expired", "This order wasn't paid in time. Please place it again.");
    if (o.paymentRef && o.paymentUrl) return { authorizationUrl: o.paymentUrl, reference: o.paymentRef };
    if (o.paymentRef) throw conflict("payment_starting", "Your payment is being set up. Try again in a moment.");

    // Claim the reference locally first, so two taps can never create two live charges.
    const reference = newReference();
    const claimed = await db
      .update(orders)
      .set({ paymentRef: reference, paymentProvider: gateway.name })
      .where(and(eq(orders.id, o.id), isNull(orders.paymentRef), eq(orders.status, "pending_payment")))
      .returning({ id: orders.id });
    if (!claimed.length) return start(slug, code);

    try {
      const { authorizationUrl } = await gateway.initialize({
        reference,
        amountPesewas: o.totalPesewas,
        currency: CURRENCY,
        email: payerEmail(o.customerPhone),
        callbackUrl: `${publicBase}/${slug.toLowerCase()}/order/${o.code}`,
        metadata: { order_code: o.code },
      });
      await db.update(orders).set({ paymentUrl: authorizationUrl }).where(eq(orders.id, o.id));
      return { authorizationUrl, reference };
    } catch (err) {
      await db.update(orders).set({ paymentRef: null, paymentProvider: null }).where(and(eq(orders.id, o.id), eq(orders.paymentRef, reference)));
      log.error({ err, order: o.code }, "payment initialize failed");
      throw new AppError(502, "payment_unavailable", "We couldn't reach the payment service. Try again in a moment.");
    }
  }

  /**
   * The only place an order becomes paid. Runs under the order's row lock, writes the
   * dedupe record in the same transaction, and checks amount, currency and reference
   * against what *we* stored. Returns what happened so callers can notify exactly once.
   */
  async function settle(ev: Evidence): Promise<SettleOutcome> {
    const key = `charge.success:${ev.reference}:${ev.verified.transactionId ?? "none"}`;
    const result = await db.transaction(async (tx) => {
      const [o] = await tx.select().from(orders).where(eq(orders.paymentRef, ev.reference)).for("update");

      const [fresh] = await tx
        .insert(paymentEvents)
        .values({
          provider: gateway.name,
          dedupeKey: key,
          reference: ev.reference,
          orderId: o?.id ?? null,
          outcome: "processing",
          source: ev.source,
          amountPesewas: ev.verified.amountPesewas,
          currency: ev.verified.currency,
          payload: (ev.payload ?? null) as object | null,
        })
        .onConflictDoNothing()
        .returning({ id: paymentEvents.id });
      if (!fresh) return { outcome: "duplicate" as const, order: o ?? null };

      const finish = async (outcome: SettleOutcome) => {
        await tx.update(paymentEvents).set({ outcome }).where(eq(paymentEvents.id, fresh.id));
        return { outcome, order: o ?? null };
      };

      if (!o) return finish("unknown_reference");

      const matches =
        ev.verified.reference === ev.reference &&
        ev.verified.currency === CURRENCY &&
        ev.verified.amountPesewas === o.totalPesewas &&
        (!ev.claimed || (ev.claimed.currency === CURRENCY && ev.claimed.amountPesewas === o.totalPesewas));
      if (!matches) {
        await tx.insert(auditLog).values({
          action: "payment.rejected_mismatch",
          entity: "order",
          entityId: o.id,
          data: { reference: ev.reference, expected: { amount: o.totalPesewas, currency: CURRENCY }, verified: ev.verified, claimed: ev.claimed ?? null },
        });
        return finish("rejected_mismatch");
      }

      const markPaid = async (from: typeof o.status, note: string) => {
        await tx.update(orders).set({ status: "paid", paidAt: new Date() }).where(eq(orders.id, o.id));
        await tx.insert(orderEvents).values({ orderId: o.id, fromStatus: from, toStatus: "paid", actor: "system", note });
      };

      if (o.status === "pending_payment") {
        await markPaid("pending_payment", "Payment confirmed by Paystack");
        return finish("paid");
      }

      if (o.status === "cancelled") {
        // Money arrived for an order we gave up on. Re-open it only if the *system* expired it and the stock is still there.
        const [expired] = await tx
          .select({ id: orderEvents.id })
          .from(orderEvents)
          .where(and(eq(orderEvents.orderId, o.id), eq(orderEvents.toStatus, "cancelled"), eq(orderEvents.actor, "system")))
          .limit(1);
        const retaken = expired ? await tryRetake(o.id) : false;
        if (retaken) {
          await markPaid("cancelled", "Paid after the payment window closed; stock was still available");
          return finish("late_paid");
        }
      }
      if (o.status === "cancelled" || o.status === "refunded") {
        await tx.insert(orderEvents).values({
          orderId: o.id,
          fromStatus: o.status,
          toStatus: o.status,
          actor: "system",
          note: "Payment received for an order that can't be fulfilled: refund needed",
        });
        await tx.insert(auditLog).values({
          action: "payment.needs_refund",
          entity: "order",
          entityId: o.id,
          data: { reference: ev.reference, amountPesewas: ev.verified.amountPesewas, orderStatus: o.status },
        });
        return finish("needs_refund");
      }
      return finish("duplicate"); // already paid or further along

      /** Retake inside a savepoint so a failed partial take can't leak. */
      async function tryRetake(orderId: string) {
        try {
          return await tx.transaction(async (sp) => {
            const ok = await retakeStock(sp, orderId);
            if (!ok) sp.rollback();
            return ok;
          });
        } catch {
          return false;
        }
      }
    });

    if (result.outcome === "needs_refund") log.error({ ref: ev.reference }, "payment received for an unfulfillable order: refund needed");
    if (result.outcome === "paid" || result.outcome === "late_paid") await afterPaid(result.order!.id);
    return result.outcome;
  }

  /** Seller and customer hear about a paid order exactly once: only the call that made the transition gets here. */
  async function afterPaid(orderId: string) {
    const [o] = await db.select().from(orders).where(eq(orders.id, orderId));
    if (!o) return;
    const [s] = await db.select().from(sellers).where(eq(sellers.id, o.sellerId));
    if (!s) return;
    const [{ n } = { n: 0 }] = await db
      .select({ n: sql<number>`coalesce(sum(${orderItems.quantity}), 0)::int` })
      .from(orderItems)
      .where(eq(orderItems.orderId, o.id));
    // Telling anyone must never undo the payment.
    sellerNotifier
      .orderPlaced({
        to: s.notifyPhone,
        storeName: s.storeName,
        code: o.code,
        customerName: o.customerName ?? "Customer",
        customerPhone: o.customerPhone,
        totalPesewas: o.totalPesewas,
        itemCount: n,
        fulfilment: o.fulfilment,
        zoneName: o.deliveryZoneName,
      })
      .catch((err) => log.error({ err, order: o.code }, "seller paid-order notification failed"));
    await notices.customer("paid", o, s.storeName);
  }

  /** Asks the provider about a reference and settles it if it was paid. Used when a webhook may have been missed. */
  async function reconcile(reference: string): Promise<SettleOutcome | null> {
    const v = await gateway.verify(reference);
    if (!v || v.status !== "success") return null;
    return settle({ reference, source: "verify", verified: v });
  }

  /** Paystack's webhook. Throws only when the provider can't be reached, so Paystack retries. */
  async function handleWebhook(raw: Buffer, signature: string | undefined, body: unknown): Promise<{ status: 200 | 401; outcome?: SettleOutcome | "ignored" }> {
    if (!validPaystackSignature(webhookSecret, raw, signature)) return { status: 401 };
    const b = (typeof body === "object" && body ? body : {}) as { event?: unknown; data?: Record<string, unknown> };
    const d = b.data ?? {};
    if (typeof b.event === "string" && b.event.startsWith("refund.") && onRefundEvent) {
      await onRefundEvent(b.event, d);
      return { status: 200, outcome: "ignored" };
    }
    if (b.event !== "charge.success") return { status: 200, outcome: "ignored" };
    const reference = typeof d.reference === "string" ? d.reference : null;
    if (!reference) return { status: 200, outcome: "ignored" };

    const verified = await gateway.verify(reference);
    if (!verified || verified.status !== "success") {
      log.warn({ ref: reference, verified: verified?.status ?? "unknown" }, "charge.success webhook not confirmed by verify");
      return { status: 200, outcome: "ignored" };
    }
    const outcome = await settle({
      reference,
      source: "webhook",
      verified,
      claimed: { amountPesewas: Number(d.amount), currency: String(d.currency ?? "") },
      payload: body,
    });
    return { status: 200, outcome };
  }

  /** What the return page polls. The reference is the proof the caller started this payment. */
  async function status(slug: string, code: string, reference: string): Promise<{ status: PayStatus }> {
    const { o } = await orderFor(slug, code);
    if (!o.paymentRef || !safeEqual(o.paymentRef, reference)) throw new AppError(404, "not_found", "That order doesn't exist.");
    if (o.status === "pending_payment") {
      try {
        await reconcile(o.paymentRef);
      } catch (err) {
        log.warn({ err, order: o.code }, "payment status check failed");
      }
      const [again] = await db.select({ status: orders.status }).from(orders).where(eq(orders.id, o.id));
      return { status: again?.status === "pending_payment" ? "pending" : again?.status === "cancelled" ? "cancelled" : "paid" };
    }
    return { status: o.status === "cancelled" || o.status === "refunded" ? "cancelled" : "paid" };
  }

  return { start, settle, reconcile, handleWebhook, status };
}

export type PaymentsService = ReturnType<typeof createPaymentsService>;
