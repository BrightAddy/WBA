import { and, asc, eq, isNotNull, lte } from "drizzle-orm";
import type { FastifyBaseLogger } from "fastify";
import type { Db } from "../../db/client.ts";
import { orderEvents, orders, sellers } from "../../db/schema.ts";
import type { PaymentsService } from "../payments/service.ts";
import type { OrderNotices } from "./notices.ts";
import { releaseStock } from "./stock.ts";

/**
 * Cancels unpaid orders whose window has closed and puts their stock back.
 * Before giving up on an order that has a payment started, it asks the provider:
 * a missed webhook must not cost a customer who actually paid their order.
 */
export function createExpiryService({
  db,
  payments,
  notices,
  log,
}: {
  db: Db;
  payments: PaymentsService;
  notices: OrderNotices;
  log: FastifyBaseLogger;
}) {
  let running = false;

  /** Returns how many orders were expired. Safe to call concurrently with itself and with payments. */
  async function expireDue(now = new Date(), batch = 50): Promise<number> {
    if (running) return 0;
    running = true;
    try {
      const due = await db
        .select({ id: orders.id, ref: orders.paymentRef })
        .from(orders)
        .where(and(eq(orders.status, "pending_payment"), isNotNull(orders.expiresAt), lte(orders.expiresAt, now)))
        .orderBy(asc(orders.expiresAt))
        .limit(batch);

      let expired = 0;
      for (const d of due) {
        try {
          if (d.ref) {
            // Can't reach the provider? Leave the order for the next sweep rather than expire a possibly-paid one.
            if ((await payments.reconcile(d.ref)) !== null) continue;
          }
          const o = await db.transaction(async (tx) => {
            const [o] = await tx.select().from(orders).where(eq(orders.id, d.id)).for("update");
            // Re-check under the lock: it may have been paid or cancelled since the list was read.
            if (!o || o.status !== "pending_payment" || !o.expiresAt || o.expiresAt > now) return null;
            await releaseStock(tx, o.id);
            await tx.update(orders).set({ status: "cancelled" }).where(eq(orders.id, o.id));
            await tx.insert(orderEvents).values({
              orderId: o.id,
              fromStatus: "pending_payment",
              toStatus: "cancelled",
              actor: "system",
              note: "Not paid within the payment window",
            });
            return o;
          });
          if (!o) continue;
          expired++;
          const [s] = await db.select({ name: sellers.storeName }).from(sellers).where(eq(sellers.id, o.sellerId));
          await notices.customer("expired", o, s?.name ?? "the store");
        } catch (err) {
          log.error({ err, orderId: d.id }, "order expiry failed");
        }
      }
      return expired;
    } finally {
      running = false;
    }
  }

  /** In-process timer. Fine for one API instance; two instances are also safe, the row lock decides. */
  function startTimer(everySec: number): () => void {
    if (everySec <= 0) return () => {};
    const t = setInterval(() => void expireDue().catch((err) => log.error({ err }, "expiry sweep failed")), everySec * 1000);
    t.unref();
    return () => clearInterval(t);
  }

  return { expireDue, startTimer };
}

export type ExpiryService = ReturnType<typeof createExpiryService>;
