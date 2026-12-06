import { sql } from "drizzle-orm";
import { afterAll, beforeAll, beforeEach, describe, expect, it } from "vitest";
import { post, setupTestApp } from "./helpers.ts";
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

const minutes = (n: number) => new Date(Date.now() + n * 60_000);
const settle = () => new Promise((r) => setTimeout(r, 15));

describe("payment window", () => {
  it("stamps every new order with its expiry (30 minutes by default)", async () => {
    const o = await shop.place();
    const at = new Date((await shop.row(o.code)).expires_at as string).getTime();
    expect(Math.abs(at - (Date.now() + 30 * 60_000))).toBeLessThan(15_000);
  });

  it("expires an unpaid order, puts the stock back, logs it and tells the customer", async () => {
    const o = await shop.placeAndPay();
    expect(await shop.stock()).toBe(1);

    expect(await t.app.expiry.expireDue(minutes(29))).toBe(0); // not yet
    expect(await t.app.expiry.expireDue(minutes(31))).toBe(1);
    await settle();

    expect(await shop.row(o.code)).toMatchObject({ status: "cancelled" });
    expect(await shop.stock()).toBe(3);
    expect((await shop.events(o.code)).at(-1)).toEqual({
      from_status: "pending_payment",
      to_status: "cancelled",
      actor: "system",
      note: "Not paid within the payment window",
    });
    expect(t.customer.kinds(o.code)).toEqual(["expired"]);
    expect(t.notifier.sent).toHaveLength(0);

    // A second sweep finds nothing: the stock is not restored twice.
    expect(await t.app.expiry.expireDue(minutes(60))).toBe(0);
    expect(await shop.stock()).toBe(3);
  });

  it("expires an order that never started paying", async () => {
    const o = await shop.place();
    expect(await t.app.expiry.expireDue(minutes(31))).toBe(1);
    expect(await shop.row(o.code)).toMatchObject({ status: "cancelled" });
    expect(await shop.stock()).toBe(3);
  });

  it("leaves paid, in-progress and legacy (no expiry) orders alone", async () => {
    const paid = await shop.placeAndPay({}, 1);
    await shop.payFully(paid.reference);
    const legacy = await shop.place({}, 1);
    await t.db.execute(sql`UPDATE orders SET expires_at = NULL WHERE code = ${legacy.code}`);

    expect(await t.app.expiry.expireDue(minutes(600))).toBe(0);
    expect(await shop.row(paid.code)).toMatchObject({ status: "paid" });
    expect(await shop.row(legacy.code)).toMatchObject({ status: "pending_payment" });
    expect(await shop.stock()).toBe(1);
  });

  it("does not expire an order that was actually paid but whose webhook was missed", async () => {
    const o = await shop.placeAndPay();
    t.gateway.settle(o.reference); // no webhook
    expect(await t.app.expiry.expireDue(minutes(31))).toBe(0);
    await settle();
    expect(await shop.row(o.code)).toMatchObject({ status: "paid" });
    expect(await shop.stock()).toBe(1);
    expect(t.notifier.sent).toHaveLength(1);
    expect(await shop.paymentEvents()).toEqual([{ outcome: "paid", source: "verify" }]);
  });

  it("does not expire an order it can't check while Paystack is unreachable", async () => {
    const o = await shop.placeAndPay();
    t.gateway.failVerify = true;
    expect(await t.app.expiry.expireDue(minutes(31))).toBe(0);
    expect(await shop.row(o.code)).toMatchObject({ status: "pending_payment" });
    t.gateway.failVerify = false;
    expect(await t.app.expiry.expireDue(minutes(31))).toBe(1);
  });

  it("stays consistent when payment and expiry collide", async () => {
    for (let i = 0; i < 6; i++) {
      shop = await openShop(t, { stock: 5 });
      const o = await shop.placeAndPay({}, 2);
      t.gateway.settle(o.reference);
      const [hook] = await Promise.all([shop.webhook(shop.chargeBody(o.reference)), t.app.expiry.expireDue(minutes(31))]);
      expect(hook.statusCode).toBe(200);
      // Whatever the interleaving, the customer who paid has a paid order and the stock is taken exactly once.
      expect(await shop.row(o.code)).toMatchObject({ status: "paid" });
      expect(await shop.stock()).toBe(3);
      expect(t.notifier.sent).toHaveLength(1);
    }
  });
});

describe("payment after the order was given up on", () => {
  it("re-opens an expired order when the stock is still there", async () => {
    const o = await shop.placeAndPay();
    await t.app.expiry.expireDue(minutes(31));
    expect(await shop.stock()).toBe(3);

    await shop.payFully(o.reference);
    await settle();
    expect(await shop.row(o.code)).toMatchObject({ status: "paid" });
    expect(await shop.stock()).toBe(1);
    expect((await shop.events(o.code)).at(-1)).toMatchObject({ from_status: "cancelled", to_status: "paid", actor: "system" });
    expect(await shop.paymentEvents()).toEqual([{ outcome: "paid", source: "webhook" }].map(() => ({ outcome: "late_paid", source: "webhook" })));
    expect(t.notifier.sent).toHaveLength(1);
    expect(t.customer.kinds(o.code)).toEqual(["expired", "paid"]);
  });

  it("flags a refund instead of overselling when someone else took the stock", async () => {
    const o = await shop.placeAndPay({}, 2);
    await t.app.expiry.expireDue(minutes(31));
    await shop.place({}, 3); // another buyer takes all three

    await shop.payFully(o.reference);
    await settle();
    expect(await shop.row(o.code)).toMatchObject({ status: "cancelled" });
    expect(await shop.stock()).toBe(0); // untouched by the failed retake, not negative
    expect(await shop.paymentEvents()).toEqual([{ outcome: "needs_refund", source: "webhook" }]);
    expect(await shop.audit()).toEqual(["payment.needs_refund"]);
    expect((await shop.events(o.code)).at(-1)?.note).toMatch(/refund needed/);
    expect(t.notifier.sent).toHaveLength(0);
  });

  it("never re-opens an order the seller cancelled on purpose", async () => {
    const o = await shop.placeAndPay();
    const id = (await shop.row(o.code)).id as string;
    await post(t.app, `/api/seller/orders/${id}/cancel`, {}, shop.kofi);
    expect(await shop.stock()).toBe(3);

    await shop.payFully(o.reference);
    expect(await shop.row(o.code)).toMatchObject({ status: "cancelled" });
    expect(await shop.stock()).toBe(3);
    expect(await shop.audit()).toEqual(["payment.needs_refund"]);
  });
});
