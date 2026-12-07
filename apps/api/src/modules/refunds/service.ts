import { and, desc, eq, inArray, sql } from "drizzle-orm";
import type { AdminRefundCandidateDto, AdminRefundDto } from "@beavance/shared";
import type { FastifyBaseLogger } from "fastify";
import type { Db } from "../../db/client.ts";
import { auditLog, orderEvents, orders, paymentEvents, refunds, sellers } from "../../db/schema.ts";
import { AppError, conflict } from "../../lib/errors.ts";
import type { OrderNotices } from "../orders/notices.ts";
import { releaseStock } from "../orders/stock.ts";
import { CURRENCY, type PaymentGateway } from "../payments/gateway.ts";

type Refund = typeof refunds.$inferSelect;

const isUnique = (err: unknown, constraint: string) => {
  const e = err as { code?: string; constraint?: string; cause?: { code?: string; constraint?: string } };
  return (e.code ?? e.cause?.code) === "23505" && (e.constraint ?? e.cause?.constraint) === constraint;
};

/**
 * Sends money back to customers. Only an admin starts a refund, always for the order's full
 * total, and at most one live refund exists per order. We record the refund *before* asking
 * Paystack, and Paystack itself refuses to refund a charge beyond its amount, so a retry after a
 * timeout can't pay out twice.
 */
export function createRefundsService({
  db,
  gateway,
  notices,
  log,
}: {
  db: Db;
  gateway: PaymentGateway;
  notices: OrderNotices;
  log: FastifyBaseLogger;
}) {
  /* ───────── Reading ───────── */

  async function list(): Promise<{ awaiting: AdminRefundCandidateDto[]; refunds: AdminRefundDto[] }> {
    const awaiting = await db.execute<{
      id: string; code: string; store_name: string; customer_name: string | null; customer_phone: string; total_pesewas: number; status: string; created_at: Date;
    }>(sql`
      SELECT o.id, o.code, s.store_name, o.customer_name, o.customer_phone, o.total_pesewas, o.status, o.created_at
      FROM orders o JOIN sellers s ON s.id = o.seller_id
      WHERE o.status = 'cancelled'
        AND EXISTS (SELECT 1 FROM payment_events pe WHERE pe.order_id = o.id AND pe.outcome = 'needs_refund')
        AND NOT EXISTS (SELECT 1 FROM refunds r WHERE r.order_id = o.id AND r.status <> 'failed')
      ORDER BY o.created_at`);
    const rows = await db
      .select({ r: refunds, code: orders.code, storeName: sellers.storeName, customerName: orders.customerName, customerPhone: orders.customerPhone })
      .from(refunds)
      .innerJoin(orders, eq(refunds.orderId, orders.id))
      .innerJoin(sellers, eq(orders.sellerId, sellers.id))
      .orderBy(desc(refunds.createdAt))
      .limit(100);
    return {
      awaiting: awaiting.rows.map((o) => ({
        orderCode: o.code,
        storeName: o.store_name,
        customerName: o.customer_name ?? "",
        customerPhone: o.customer_phone,
        amountPesewas: o.total_pesewas,
        why: "Paid after the order was cancelled and the stock was gone, or the seller had cancelled it.",
      })),
      refunds: rows.map(({ r, ...x }) => ({
        id: r.id,
        orderCode: x.code,
        storeName: x.storeName,
        customerName: x.customerName ?? "",
        customerPhone: x.customerPhone,
        amountPesewas: r.amountPesewas,
        status: r.status as AdminRefundDto["status"],
        reason: r.reason,
        failureNote: r.failureNote,
        createdAt: r.createdAt.toISOString(),
      })),
    };
  }

  /* ───────── Requesting ───────── */

  /**
   * Records the intent (and, for a paid order that hasn't left the seller yet, cancels it and
   * restocks) in one transaction, then asks Paystack. If Paystack can't be reached the record
   * stays "requested" and the admin can resend it.
   */
  async function request(adminId: string, orderCode: string, reason: string): Promise<{ id: string; status: Refund["status"] }> {
    const refundId = await db.transaction(async (tx) => {
      const [found] = await tx.select({ id: orders.id }).from(orders).where(eq(orders.code, orderCode.toUpperCase()));
      if (!found) throw new AppError(404, "not_found", "No order has that code.");
      const [o] = await tx.select().from(orders).where(eq(orders.id, found.id)).for("update");
      if (!o) throw new AppError(404, "not_found", "No order has that code.");
      if (!o.paymentRef) throw conflict("not_paid", "No payment was started for this order, so there is nothing to refund.");

      // Money must actually have arrived and been confirmed, not merely been attempted.
      const [received] = await tx
        .select({ id: paymentEvents.id })
        .from(paymentEvents)
        .where(and(eq(paymentEvents.orderId, o.id), inArray(paymentEvents.outcome, ["paid", "late_paid", "needs_refund"])))
        .limit(1);
      if (!received) throw conflict("not_paid", "No confirmed payment exists for this order, so there is nothing to refund.");

      const cancelNow = o.status === "paid" || o.status === "preparing";
      if (!cancelNow && o.status !== "cancelled") {
        throw conflict(
          o.status === "refunded" ? "already_refunded" : "too_late",
          o.status === "refunded" ? "This order has already been refunded." : "This order is already on its way or delivered. Resolve it with the seller first.",
        );
      }

      let refund: Refund;
      try {
        const [row] = await tx
          .insert(refunds)
          .values({ orderId: o.id, paymentRef: o.paymentRef, amountPesewas: o.totalPesewas, reason, requestedBy: adminId })
          .returning();
        refund = row!;
      } catch (err) {
        if (isUnique(err, "refunds_one_live_per_order_uq")) throw conflict("refund_exists", "This order already has a refund in progress or done.");
        throw err;
      }

      if (cancelNow) {
        await releaseStock(tx, o.id);
        await tx.update(orders).set({ status: "cancelled" }).where(eq(orders.id, o.id));
      }
      await tx.insert(orderEvents).values({
        orderId: o.id,
        fromStatus: o.status,
        toStatus: "cancelled",
        actor: "admin",
        actorAccountId: adminId,
        note: `${cancelNow ? "Cancelled by admin. " : ""}Refund requested: ${reason}`,
      });
      await tx.insert(auditLog).values({
        actorAccountId: adminId,
        action: "refund.requested",
        entity: "order",
        entityId: o.id,
        data: { refundId: refund.id, amountPesewas: o.totalPesewas, reason, orderStatus: o.status },
      });
      return refund.id;
    });
    return send(refundId);
  }

  /** Re-sends a refund that never reached Paystack, or starts a fresh one after a failed refund. */
  async function retry(adminId: string, refundId: string) {
    const [r] = await db.select().from(refunds).where(eq(refunds.id, refundId));
    if (!r) throw new AppError(404, "not_found", "That refund doesn't exist.");
    if (r.status === "requested") return send(r.id);
    if (r.status === "failed") {
      const [o] = await db.select({ code: orders.code }).from(orders).where(eq(orders.id, r.orderId));
      return request(adminId, o!.code, `Retry after failure: ${r.reason}`);
    }
    throw conflict("nothing_to_retry", r.status === "processed" ? "This refund has already gone through." : "This refund is with Paystack; wait for it to finish.");
  }

  /** Talks to Paystack for a "requested" refund. The row lock means two clicks can't send it twice. */
  async function send(refundId: string): Promise<{ id: string; status: Refund["status"] }> {
    type Out = { status: Refund["status"]; accepted: boolean; processed?: boolean; error?: string };
    const out: Out = await db.transaction(async (tx) => {
      const [r] = await tx.select().from(refunds).where(eq(refunds.id, refundId)).for("update");
      if (!r || r.status !== "requested") return { status: r?.status ?? "failed", accepted: false };
      try {
        const res = await gateway.refund({ reference: r.paymentRef, amountPesewas: r.amountPesewas, currency: CURRENCY, note: `Order refund: ${r.reason}`.slice(0, 200) });
        await tx
          .update(refunds)
          .set({ status: res.status === "processed" ? "pending" : res.status, providerRefundId: res.providerRefundId, failureNote: res.status === "failed" ? "Paystack rejected the refund" : null, updatedAt: new Date() })
          .where(eq(refunds.id, r.id));
        return { status: res.status === "processed" ? "pending" : res.status, accepted: res.status !== "failed", processed: res.status === "processed" };
      } catch (err) {
        log.error({ err, refundId }, "refund request to paystack failed");
        const note = err instanceof Error ? err.message.slice(0, 300) : "unknown error";
        await tx.update(refunds).set({ failureNote: note, updatedAt: new Date() }).where(eq(refunds.id, r.id));
        return { status: "requested", accepted: false, error: note };
      }
    });

    if (out.error) throw new AppError(502, "refund_not_sent", "Paystack couldn't be reached, so the refund wasn't sent. It's saved; use Resend to try again.");
    if (out.processed) {
      await settleProcessed(refundId);
    } else if (out.accepted) {
      await notifyStarted(refundId);
    }
    const [now] = await db.select({ id: refunds.id, status: refunds.status }).from(refunds).where(eq(refunds.id, refundId));
    return { id: now!.id, status: now!.status };
  }

  /* ───────── Outcomes (from Paystack's reply or its webhook) ───────── */

  async function notifyStarted(refundId: string) {
    const ctx = await orderOf(refundId);
    if (ctx) await notices.customer("refund_started", ctx.order, ctx.storeName);
  }

  async function orderOf(refundId: string) {
    const [row] = await db
      .select({ o: orders, storeName: sellers.storeName })
      .from(refunds)
      .innerJoin(orders, eq(refunds.orderId, orders.id))
      .innerJoin(sellers, eq(orders.sellerId, sellers.id))
      .where(eq(refunds.id, refundId));
    return row ? { order: row.o, storeName: row.storeName } : null;
  }

  /** Money has reached the customer. Idempotent: only the call that makes the transition notifies. */
  async function settleProcessed(refundId: string): Promise<boolean> {
    const moved = await db.transaction(async (tx) => {
      const [r] = await tx.select().from(refunds).where(eq(refunds.id, refundId)).for("update");
      if (!r || r.status === "processed") return false;
      await tx.update(refunds).set({ status: "processed", failureNote: null, updatedAt: new Date() }).where(eq(refunds.id, r.id));
      const [o] = await tx.select().from(orders).where(eq(orders.id, r.orderId)).for("update");
      if (o && o.status === "cancelled") {
        await tx.update(orders).set({ status: "refunded" }).where(eq(orders.id, o.id));
        await tx.insert(orderEvents).values({ orderId: o.id, fromStatus: "cancelled", toStatus: "refunded", actor: "system", note: "Refund processed by Paystack" });
      }
      return true;
    });
    if (moved) {
      const ctx = await orderOf(refundId);
      if (ctx) await notices.customer("refunded", ctx.order, ctx.storeName);
    }
    return moved;
  }

  async function settleFailed(refundId: string, note: string): Promise<void> {
    await db.transaction(async (tx) => {
      const [r] = await tx.select().from(refunds).where(eq(refunds.id, refundId)).for("update");
      if (!r || r.status === "processed" || r.status === "failed") return;
      await tx.update(refunds).set({ status: "failed", failureNote: note, updatedAt: new Date() }).where(eq(refunds.id, r.id));
      await tx.insert(auditLog).values({ action: "refund.failed", entity: "order", entityId: r.orderId, data: { refundId: r.id, note } });
    });
  }

  /**
   * Paystack's refund.* webhooks (already signature-checked by the caller). Matched to our record
   * by the charge's reference; anything we didn't start is ignored. Amount is only logged: we have
   * not confirmed Paystack's unit for refund events against a live account, and the refund itself
   * was created by us for exactly the order total.
   */
  async function handleEvent(event: string, data: Record<string, unknown>): Promise<"handled" | "duplicate" | "ignored"> {
    const tx = data.transaction_reference ?? (data.transaction as { reference?: unknown } | undefined)?.reference;
    if (typeof tx !== "string") return "ignored";
    const [r] = await db.select().from(refunds).where(eq(refunds.paymentRef, tx)).orderBy(desc(refunds.createdAt)).limit(1);
    if (!r) {
      log.warn({ event, ref: tx }, "refund webhook for a charge we never refunded");
      return "ignored";
    }
    const key = `${event}:${tx}:${String(data.id ?? data.refund_reference ?? "")}`;
    const [fresh] = await db
      .insert(paymentEvents)
      .values({ provider: gateway.name, dedupeKey: key, reference: tx, orderId: r.orderId, outcome: event.replace(".", "_"), source: "webhook", payload: data as object })
      .onConflictDoNothing()
      .returning({ id: paymentEvents.id });
    if (!fresh) return "duplicate";

    if (data.amount != null && Number(data.amount) !== r.amountPesewas) {
      log.warn({ event, ref: tx, got: data.amount, expected: r.amountPesewas }, "refund webhook amount differs from our record (unit unconfirmed)");
    }
    if (event === "refund.processed") await settleProcessed(r.id);
    else if (event === "refund.failed") await settleFailed(r.id, "Paystack reported the refund failed");
    else if (r.status === "requested") {
      await db.update(refunds).set({ status: "pending", updatedAt: new Date() }).where(and(eq(refunds.id, r.id), eq(refunds.status, "requested")));
      await notifyStarted(r.id);
    }
    return "handled";
  }

  return { list, request, retry, handleEvent };
}

export type RefundsService = ReturnType<typeof createRefundsService>;
