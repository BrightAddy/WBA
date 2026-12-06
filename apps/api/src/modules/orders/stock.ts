import { eq, sql } from "drizzle-orm";
import type { Db } from "../../db/client.ts";
import { orderItems, productVariants } from "../../db/schema.ts";

export type Tx = Parameters<Parameters<Db["transaction"]>[0]>[0];

/** Puts an order's quantities back on the shelf. Variants deleted since have nothing to restore. */
export async function releaseStock(tx: Tx, orderId: string) {
  const items = await tx.select().from(orderItems).where(eq(orderItems.orderId, orderId));
  for (const i of items) {
    if (!i.variantId) continue;
    await tx
      .update(productVariants)
      .set({ stock: sql`${productVariants.stock} + ${i.quantity}` })
      .where(eq(productVariants.id, i.variantId));
  }
}

/** Takes the quantities again, all or nothing. False (and nothing taken) if any line can't be covered. */
export async function retakeStock(tx: Tx, orderId: string): Promise<boolean> {
  const items = await tx.select().from(orderItems).where(eq(orderItems.orderId, orderId));
  for (const i of items) {
    if (!i.variantId) return false;
    const taken = await tx
      .update(productVariants)
      .set({ stock: sql`${productVariants.stock} - ${i.quantity}` })
      .where(sql`${productVariants.id} = ${i.variantId} AND ${productVariants.stock} >= ${i.quantity}`)
      .returning({ id: productVariants.id });
    if (!taken.length) return false; // caller rolls the whole transaction back
  }
  return true;
}
