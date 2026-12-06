import { sql } from "drizzle-orm";
import { afterAll, beforeAll, beforeEach, describe, expect, it } from "vitest";
import { approve, post, send, setupTestApp, signUpSeller } from "./helpers.ts";
import { openShop } from "./shop.ts";

let t: Awaited<ReturnType<typeof setupTestApp>>;
let shop: Awaited<ReturnType<typeof openShop>>;

beforeAll(async () => (t = await setupTestApp()));
afterAll(async () => {
  await t.app.close();
  await t.pool.end();
});
beforeEach(async () => {
  shop = await openShop(t);
});

async function paidOrder(o: object = {}) {
  const placed = await shop.placeAndPay(o, 1);
  await shop.payFully(placed.reference);
  const id = (await shop.row(placed.code)).id as string;
  return { ...placed, id };
}
const step = (id: string, status: string, cookie = shop.kofi) => post(t.app, `/api/seller/orders/${id}/status`, { status }, cookie);

describe("order progress", () => {
  it("walks a delivery order from paid to delivered, logging each step and messaging the customer", async () => {
    const o = await paidOrder();
    for (const s of ["preparing", "out_for_delivery", "delivered"]) expect((await step(o.id, s)).statusCode).toBe(204);

    expect(await shop.row(o.code)).toMatchObject({ status: "delivered" });
    expect((await shop.row(o.code)).delivered_at).toBeTruthy();
    expect((await shop.events(o.code)).map((e) => `${e.from_status}>${e.to_status}:${e.actor}`)).toEqual([
      "null>pending_payment:customer",
      "pending_payment>paid:system",
      "paid>preparing:seller",
      "preparing>out_for_delivery:seller",
      "out_for_delivery>delivered:seller",
    ]);
    expect(t.customer.kinds(o.code)).toEqual(["paid", "preparing", "out_for_delivery", "delivered"]);
    expect(t.customer.sent.at(-1)!.text).toContain(`Order ${o.code}`);
    expect(t.customer.sent.at(-1)!.text).toContain("delivered");
  });

  it("lets pickup orders skip 'out for delivery'", async () => {
    await send(t.app, "PUT", "/api/seller/delivery/settings", shop.kofi, { pickupEnabled: true, pickupAddress: "Shop 4, Madina Market", freeDeliveryOverPesewas: null });
    const o = await paidOrder({ fulfilment: "pickup", zoneId: null, addressText: null });
    expect((await step(o.id, "preparing")).statusCode).toBe(204);
    expect((await step(o.id, "out_for_delivery")).statusCode).toBe(409);
    expect((await step(o.id, "delivered")).statusCode).toBe(204);
    expect(t.customer.sent.at(-1)!.text).toContain("collected");
  });

  it("refuses skipped, repeated, backwards and unpaid moves", async () => {
    const unpaid = await shop.place({}, 1);
    const uid = (await shop.row(unpaid.code)).id as string;
    const r = await step(uid, "preparing");
    expect(r.statusCode).toBe(409);
    expect(r.json().error.message).toMatch(/hasn't been paid/);

    const o = await paidOrder();
    expect((await step(o.id, "delivered")).statusCode).toBe(409); // skip
    expect((await step(o.id, "out_for_delivery")).statusCode).toBe(409); // skip
    expect((await step(o.id, "preparing")).statusCode).toBe(204);
    expect((await step(o.id, "preparing")).statusCode).toBe(409); // repeat
    expect((await step(o.id, "out_for_delivery")).statusCode).toBe(204);
    expect((await step(o.id, "delivered")).statusCode).toBe(204);
    expect((await step(o.id, "preparing")).statusCode).toBe(409); // backwards
    expect((await step(o.id, "delivered")).statusCode).toBe(409);
    expect((await post(t.app, `/api/seller/orders/${o.id}/status`, { status: "completed" }, shop.kofi)).statusCode).toBe(400);
    expect((await post(t.app, `/api/seller/orders/${o.id}/status`, {}, shop.kofi)).statusCode).toBe(400);
  });

  it("applies one of two simultaneous taps, not both", async () => {
    const o = await paidOrder();
    const rs = await Promise.all([step(o.id, "preparing"), step(o.id, "preparing"), step(o.id, "preparing")]);
    expect(rs.map((r) => r.statusCode).sort()).toEqual([204, 409, 409]);
    expect(t.customer.kinds(o.code)).toEqual(["paid", "preparing"]);
  });

  it("only lets a seller touch their own orders", async () => {
    const o = await paidOrder();
    const ama = await signUpSeller(t.app, t.sender, "0551234567", "ama-wear");
    await approve(t.db, "ama-wear");
    expect((await step(o.id, "preparing", ama)).statusCode).toBe(404);
    expect((await shop.row(o.code)).status).toBe("paid");
  });

  it("still moves the order when the WhatsApp message can't be sent", async () => {
    const o = await paidOrder();
    t.customer.fail = true;
    expect((await step(o.id, "preparing")).statusCode).toBe(204);
    expect(await shop.row(o.code)).toMatchObject({ status: "preparing" });
  });

  it("uses free text inside the 24h window and a template outside it", async () => {
    const o = await paidOrder();
    expect(t.customer.sent.at(-1)).toMatchObject({ kind: "paid", windowOpen: false });

    // The customer has written to the shared number in the last hour.
    await t.db.execute(sql`
      WITH c AS (SELECT id, active_seller_id FROM customers LIMIT 1),
      v AS (INSERT INTO conversations (seller_id, customer_id)
            SELECT (SELECT id FROM sellers LIMIT 1), c.id FROM c RETURNING id)
      INSERT INTO messages (conversation_id, direction, sender, body) SELECT id, 'inbound', 'customer', 'hi' FROM v`);
    await step(o.id, "preparing");
    expect(t.customer.sent.at(-1)).toMatchObject({ kind: "preparing", windowOpen: true });

    await t.db.execute(sql`UPDATE messages SET created_at = now() - interval '25 hours'`);
    await step(o.id, "out_for_delivery");
    expect(t.customer.sent.at(-1)).toMatchObject({ kind: "out_for_delivery", windowOpen: false });
  });

  it("tells the customer when the seller cancels an unpaid order", async () => {
    const o = await shop.place({}, 1);
    const id = (await shop.row(o.code)).id as string;
    expect((await post(t.app, `/api/seller/orders/${id}/cancel`, {}, shop.kofi)).statusCode).toBe(204);
    expect(t.customer.kinds(o.code)).toEqual(["cancelled"]);
  });

  it("lists orders with their expiry for the dashboard", async () => {
    await shop.place({}, 1);
    const list = (await send(t.app, "GET", "/api/seller/orders", shop.kofi)).json().orders;
    expect(list[0].status).toBe("pending_payment");
    expect(new Date(list[0].expiresAt).getTime()).toBeGreaterThan(Date.now());
  });
});
