import { and, eq, gt, sql } from "drizzle-orm";
import type { FastifyBaseLogger } from "fastify";
import { formatCedis } from "@beavance/shared";
import type { Db } from "../../db/client.ts";
import { conversations, messages, orders } from "../../db/schema.ts";
import type { CustomerNotifier, OrderUpdateKind } from "../../lib/whatsapp.ts";

type OrderRow = Pick<typeof orders.$inferSelect, "code" | "customerId" | "customerPhone" | "fulfilment"> & { totalPesewas?: number };

function wording(kind: OrderUpdateKind, o: Pick<OrderRow, "code" | "fulfilment">, store: string, amount: string): string {
  switch (kind) {
    case "paid":
      return `✅ Payment received for order ${o.code}. ${store} will start preparing it soon.`;
    case "preparing":
      return `🧵 ${store} is preparing your order ${o.code}.`;
    case "out_for_delivery":
      return `🚚 Your order ${o.code} from ${store} is out for delivery.`;
    case "delivered":
      return o.fulfilment === "pickup"
        ? `📦 Order ${o.code} has been collected. Thanks for shopping with ${store}!`
        : `📦 Order ${o.code} from ${store} has been delivered. Enjoy!`;
    case "expired":
      return `Order ${o.code} from ${store} wasn't paid in time, so it was cancelled and the items released. You can order again any time.`;
    case "refund_started":
      return `Order ${o.code} from ${store} was cancelled and your refund of ${amount} is on its way to your MoMo wallet.`;
    case "refunded":
      return `Your refund of ${amount} for order ${o.code} from ${store} has been sent. It can take a little while to show in your MoMo wallet.`;
    case "cancelled":
      return `Order ${o.code} from ${store} was cancelled by the seller.`;
  }
}

/** Sends customers their order updates, choosing free text or template by the 24h window. Never throws. */
export function createOrderNotices({ db, notifier, log }: { db: Db; notifier: CustomerNotifier; log: FastifyBaseLogger }) {
  async function windowOpen(customerId: string): Promise<boolean> {
    const [row] = await db
      .select({ id: messages.id })
      .from(messages)
      .innerJoin(conversations, eq(messages.conversationId, conversations.id))
      .where(
        and(
          eq(conversations.customerId, customerId),
          eq(messages.direction, "inbound"),
          gt(messages.createdAt, sql`now() - interval '24 hours'`),
        ),
      )
      .limit(1);
    return Boolean(row);
  }

  async function customer(kind: OrderUpdateKind, o: OrderRow, storeName: string): Promise<void> {
    try {
      await notifier.send({
        to: o.customerPhone,
        storeName,
        code: o.code,
        kind,
        text: wording(kind, o, storeName, formatCedis(o.totalPesewas ?? 0)),
        windowOpen: await windowOpen(o.customerId),
      });
    } catch (err) {
      log.error({ err, order: o.code, kind }, "customer order notice failed");
    }
  }

  return { customer };
}

export type OrderNotices = ReturnType<typeof createOrderNotices>;
