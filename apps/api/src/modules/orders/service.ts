import { desc, eq, and, inArray } from "drizzle-orm";
import type { FulfilmentStep, SellerOrderDto } from "@beavance/shared";
import type { Db } from "../../db/client.ts";
import { orderEvents, orderItems, orders, sellers } from "../../db/schema.ts";
import { AppError } from "../../lib/errors.ts";
import { placedView } from "../store/service.ts";
import type { OrderNotices } from "./notices.ts";
import { releaseStock } from "./stock.ts";

/** What a seller may do next, by current status. Pickup orders have no "out for delivery". */
function allowedNext(status: string, fulfilment: "delivery" | "pickup"): FulfilmentStep[] {
  if (status === "paid") return ["preparing"];
  if (status === "preparing") return [fulfilment === "pickup" ? "delivered" : "out_for_delivery"];
  if (status === "out_for_delivery") return ["delivered"];
  return [];
}

export function createOrdersService({ db, notices }: { db: Db; notices: OrderNotices }) {
  async function list(sellerId: string, limit = 100): Promise<SellerOrderDto[]> {
    const [seller] = await db.select({ name: sellers.storeName }).from(sellers).where(eq(sellers.id, sellerId));
    const rows = await db.select().from(orders).where(eq(orders.sellerId, sellerId)).orderBy(desc(orders.createdAt)).limit(limit);
    if (!rows.length) return [];
    const items = await db
      .select()
      .from(orderItems)
      .where(inArray(orderItems.orderId, rows.map((r) => r.id)));
    return rows.map((o) => ({
      ...placedView(o, items.filter((i) => i.orderId === o.id), seller!.name),
      id: o.id,
      status: o.status,
      addressText: o.addressText,
      landmark: o.landmark,
      note: o.note,
      channel: o.channel,
    }));
  }

  /**
   * Cancels an order that hasn't been paid and puts its stock back. Paid orders
   * are cancelled through refunds (not built yet), never silently here.
   */
  async function cancelUnpaid(sellerId: string, orderId: string, actorAccountId: string) {
    const cancelled = await db.transaction(async (tx) => {
      const [o] = await tx
        .select()
        .from(orders)
        .where(and(eq(orders.id, orderId), eq(orders.sellerId, sellerId)))
        .for("update");
      if (!o) throw new AppError(404, "not_found", "That order doesn't exist.");
      if (o.status !== "pending_payment") {
        throw new AppError(409, "not_cancellable", "Only orders waiting for payment can be cancelled here.");
      }
      await releaseStock(tx, o.id);
      await tx.update(orders).set({ status: "cancelled" }).where(eq(orders.id, o.id));
      await tx.insert(orderEvents).values({
        orderId: o.id,
        fromStatus: "pending_payment",
        toStatus: "cancelled",
        actor: "seller",
        actorAccountId,
        note: "Cancelled by the seller before payment",
      });
      return o;
    });
    const [s] = await db.select({ name: sellers.storeName }).from(sellers).where(eq(sellers.id, sellerId));
    await notices.customer("cancelled", cancelled, s?.name ?? "the store");
  }

  /** paid → preparing → out for delivery → delivered. Row-locked, so two taps can't both move it. */
  async function advance(sellerId: string, orderId: string, to: FulfilmentStep, actorAccountId: string) {
    const o = await db.transaction(async (tx) => {
      const [o] = await tx
        .select()
        .from(orders)
        .where(and(eq(orders.id, orderId), eq(orders.sellerId, sellerId)))
        .for("update");
      if (!o) throw new AppError(404, "not_found", "That order doesn't exist.");
      if (!allowedNext(o.status, o.fulfilment).includes(to)) {
        throw new AppError(409, "bad_transition", o.status === "pending_payment" ? "This order hasn't been paid yet." : "That isn't the next step for this order.");
      }
      await tx
        .update(orders)
        .set({ status: to, ...(to === "delivered" && { deliveredAt: new Date() }) })
        .where(eq(orders.id, o.id));
      await tx.insert(orderEvents).values({
        orderId: o.id,
        fromStatus: o.status,
        toStatus: to,
        actor: "seller",
        actorAccountId,
        note: null,
      });
      return o;
    });
    const [s] = await db.select({ name: sellers.storeName }).from(sellers).where(eq(sellers.id, sellerId));
    await notices.customer(to, o, s?.name ?? "the store");
  }

  return { list, cancelUnpaid, advance };
}

export type OrdersService = ReturnType<typeof createOrdersService>;
