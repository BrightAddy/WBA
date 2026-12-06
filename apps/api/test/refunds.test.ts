import { sql } from "drizzle-orm";
import { afterAll, beforeAll, beforeEach, describe, expect, it } from "vitest";
import { post, send, setupTestApp, signIn } from "./helpers.ts";
import { openShop } from "./shop.ts";

let t: Awaited<ReturnType<typeof setupTestApp>>;
let shop: Awaited<ReturnType<typeof openShop>>;
let admin: string;

beforeAll(async () => (t = await setupTestApp()));
afterAll(async () => {
  await t.app.close();
  await t.pool.end();
});
beforeEach(async () => {
  shop = await openShop(t);
  t.gateway.refundOutcome = "pending";
  t.gateway.failRefund = false;
  t.gateway.refundCalls.length = 0;
  t.gateway.refundedRefs.clear();
  admin = await signIn(t.app, t.sender, "0200000000");
});

const settle = () => new Promise((r) => setTimeout(r, 15));
const refund = (orderCode: string, reason = "Customer paid but we could not supply", cookie = admin) => post(t.app, "/api/admin/refunds", { orderCode, reason }, cookie);
const list = async () => (await send(t.app, "GET", "/api/admin/refunds", admin)).json() as { awaiting: { orderCode: string }[]; refunds: { id: string; orderCode: string; status: string; failureNote: string | null }[] };
const refundRow = async (code: string) =>
  (await t.db.execute(sql`SELECT r.* FROM refunds r JOIN orders o ON o.id = r.order_id WHERE o.code = ${code} ORDER BY r.created_at DESC`)).rows as Record<string, unknown>[];
const refundEvent = (event: string, reference: string, extra: object = {}) =>
  shop.webhook(JSON.stringify({ event, data: { id: 555, status: event.split(".")[1], transaction_reference: reference, amount: 18500, currency: "GHS", ...extra } }));

/** Paid after the system expired it, with the stock gone: money received, order unfulfillable. */
async function needsRefundOrder() {
  const o = await shop.placeAndPay({}, 2);
  await t.app.expiry.expireDue(new Date(Date.now() + 31 * 60_000));
  await shop.place({}, 3);
  await shop.payFully(o.reference);
  expect(await shop.paymentEvents()).toEqual([{ outcome: "needs_refund", source: "webhook" }]);
  return o;
}

describe("refunding an order that was paid but can't be fulfilled", () => {
  it("lists it for the admin, sends the full total to Paystack, and finishes on the webhook", async () => {
    const o = await needsRefundOrder();
    expect((await list()).awaiting.map((a) => a.orderCode)).toEqual([o.code]);

    const r = await refund(o.code);
    expect(r.statusCode).toBe(201);
    expect(r.json().refund.status).toBe("pending");
    expect(t.gateway.refundCalls).toEqual([{ reference: o.reference, amountPesewas: 18500, currency: "GHS", note: expect.stringContaining("could not supply") }]);
    expect((await refundRow(o.code))[0]).toMatchObject({ status: "pending", amount_pesewas: 18500, payment_ref: o.reference, provider_refund_id: "7001" });
    expect((await list()).awaiting).toEqual([]);
    await settle();
    expect(t.customer.kinds(o.code)).toEqual(["expired", "refund_started"]);
    expect(t.customer.sent.at(-1)!.text).toContain("GH₵185");
    expect(await shop.row(o.code)).toMatchObject({ status: "cancelled" }); // not "refunded" until the money has moved

    expect((await refundEvent("refund.processed", o.reference)).statusCode).toBe(200);
    await settle();
    expect(await shop.row(o.code)).toMatchObject({ status: "refunded" });
    expect((await refundRow(o.code))[0]).toMatchObject({ status: "processed" });
    expect(t.customer.kinds(o.code)).toEqual(["expired", "refund_started", "refunded"]);
    expect((await shop.events(o.code)).at(-1)).toMatchObject({ from_status: "cancelled", to_status: "refunded", actor: "system" });
    expect(await shop.audit()).toContain("refund.requested");

    // Paystack redelivers: nothing changes and the customer isn't told twice.
    expect((await refundEvent("refund.processed", o.reference)).statusCode).toBe(200);
    await settle();
    expect(t.customer.kinds(o.code)).toEqual(["expired", "refund_started", "refunded"]);
    expect(t.gateway.refundCalls).toHaveLength(1);
  });

  it("completes straight away when Paystack reports the refund processed", async () => {
    t.gateway.refundOutcome = "processed";
    const o = await needsRefundOrder();
    expect((await refund(o.code)).json().refund.status).toBe("processed");
    await settle();
    expect(await shop.row(o.code)).toMatchObject({ status: "refunded" });
    expect(t.customer.kinds(o.code)).toEqual(["expired", "refunded"]);
  });

  it("keeps a failed refund as history, lets the admin try again, and never double-refunds", async () => {
    const o = await needsRefundOrder();
    await refund(o.code);
    expect((await refundEvent("refund.failed", o.reference)).statusCode).toBe(200);
    let rows = await refundRow(o.code);
    expect(rows[0]).toMatchObject({ status: "failed", failure_note: "Paystack reported the refund failed" });
    expect(await shop.row(o.code)).toMatchObject({ status: "cancelled" });
    expect((await list()).awaiting.map((a) => a.orderCode)).toEqual([o.code]); // back on the to-do list

    // Paystack lets a failed refund be retried, so the stand-in forgets the failed attempt.
    t.gateway.refundedRefs.clear();
    const failed = (await list()).refunds[0]!;
    const again = await post(t.app, `/api/admin/refunds/${failed.id}/retry`, {}, admin);
    expect(again.statusCode).toBe(200);
    rows = await refundRow(o.code);
    expect(rows.map((r) => r.status)).toEqual(["pending", "failed"]);

    await refundEvent("refund.processed", o.reference, { id: 556 });
    expect(await shop.row(o.code)).toMatchObject({ status: "refunded" });
    // Once refunded, no further attempt is possible.
    expect((await refund(o.code)).json().error.code).toBe("already_refunded");
  });
});

describe("refunding a paid order before it ships", () => {
  it("cancels it, puts the stock back, and refunds", async () => {
    const o = await shop.placeAndPay({}, 2);
    await shop.payFully(o.reference);
    const id = (await shop.row(o.code)).id as string;
    await post(t.app, `/api/seller/orders/${id}/status`, { status: "preparing" }, shop.kofi);
    expect(await shop.stock()).toBe(1);

    expect((await refund(o.code, "Seller is out of stock")).statusCode).toBe(201);
    expect(await shop.row(o.code)).toMatchObject({ status: "cancelled" });
    expect(await shop.stock()).toBe(3);
    expect((await shop.events(o.code)).at(-1)).toMatchObject({ from_status: "preparing", to_status: "cancelled", actor: "admin" });
    expect((await shop.events(o.code)).at(-1)!.note).toContain("Seller is out of stock");
    // The seller can't carry on with a cancelled order.
    expect((await post(t.app, `/api/seller/orders/${id}/status`, { status: "out_for_delivery" }, shop.kofi)).statusCode).toBe(409);
  });

  it("refuses once the order is out for delivery or delivered", async () => {
    const o = await shop.placeAndPay({}, 1);
    await shop.payFully(o.reference);
    const id = (await shop.row(o.code)).id as string;
    for (const s of ["preparing", "out_for_delivery"]) await post(t.app, `/api/seller/orders/${id}/status`, { status: s }, shop.kofi);
    expect((await refund(o.code)).json().error.code).toBe("too_late");
    await post(t.app, `/api/seller/orders/${id}/status`, { status: "delivered" }, shop.kofi);
    expect((await refund(o.code)).json().error.code).toBe("too_late");
    expect(t.gateway.refundCalls).toHaveLength(0);
    expect(await refundRow(o.code)).toHaveLength(0);
  });
});

describe("what can't be refunded", () => {
  it("rejects unpaid orders, orders whose payment was refused, and unknown codes", async () => {
    const unpaid = await shop.place({}, 1);
    expect((await refund(unpaid.code)).json().error.code).toBe("not_paid");

    const started = await shop.placeAndPay({}, 1);
    expect((await refund(started.code)).json().error.code).toBe("not_paid");

    const tampered = await shop.placeAndPay({}, 1);
    t.gateway.settle(tampered.reference, { amountPesewas: 100 });
    await shop.webhook(shop.chargeBody(tampered.reference));
    expect((await refund(tampered.code)).json().error.code).toBe("not_paid"); // handled by hand: the amount isn't the order's

    expect((await refund("ZZZZZZ")).statusCode).toBe(404);
    expect(t.gateway.refundCalls).toHaveLength(0);
  });

  it("allows one live refund per order, even under concurrent clicks", async () => {
    const o = await needsRefundOrder();
    const rs = await Promise.all(Array.from({ length: 5 }, () => refund(o.code)));
    expect(rs.map((r) => r.statusCode).sort()).toEqual([201, 409, 409, 409, 409]);
    expect(t.gateway.refundCalls).toHaveLength(1);
    expect(await refundRow(o.code)).toHaveLength(1);
  });

  it("is admin only, and validates the reason", async () => {
    const o = await needsRefundOrder();
    expect((await refund(o.code, "x".repeat(10), shop.kofi)).statusCode).toBe(403);
    expect((await post(t.app, "/api/admin/refunds", { orderCode: o.code, reason: "x".repeat(10) })).statusCode).toBe(401);
    expect((await send(t.app, "GET", "/api/admin/refunds", shop.kofi)).statusCode).toBe(403);
    expect((await refund(o.code, "no")).statusCode).toBe(400);
    expect(t.gateway.refundCalls).toHaveLength(0);
  });
});

describe("when Paystack can't be reached", () => {
  it("saves the refund, says it wasn't sent, and sends it once on retry", async () => {
    const o = await needsRefundOrder();
    t.gateway.failRefund = true;
    const down = await refund(o.code);
    expect(down.statusCode).toBe(502);
    expect(down.json().error.code).toBe("refund_not_sent");
    const [row] = await refundRow(o.code);
    expect(row).toMatchObject({ status: "requested", failure_note: "provider down" });
    expect(t.customer.kinds(o.code)).toEqual(["expired"]); // nobody was told a refund is coming
    expect((await refund(o.code)).json().error.code).toBe("refund_exists"); // can't start a second one beside it

    t.gateway.failRefund = false;
    const rs = await Promise.all([1, 2, 3].map(() => post(t.app, `/api/admin/refunds/${row!.id}/retry`, {}, admin)));
    expect(t.gateway.refundCalls).toHaveLength(1);
    expect(rs.some((r) => r.statusCode === 200)).toBe(true);
    expect((await refundRow(o.code))[0]).toMatchObject({ status: "pending", failure_note: null });
    await settle();
    expect(t.customer.kinds(o.code)).toEqual(["expired", "refund_started"]);
  });

  it("marks the refund failed when Paystack rejects it outright", async () => {
    t.gateway.refundOutcome = "failed";
    const o = await needsRefundOrder();
    expect((await refund(o.code)).json().refund.status).toBe("failed");
    expect((await list()).awaiting.map((a) => a.orderCode)).toEqual([o.code]);
  });

  it("keeps the cancel and restock of a paid order even if the refund isn't sent yet", async () => {
    const o = await shop.placeAndPay({}, 2);
    await shop.payFully(o.reference);
    t.gateway.failRefund = true;
    expect((await refund(o.code)).statusCode).toBe(502);
    expect(await shop.row(o.code)).toMatchObject({ status: "cancelled" });
    expect(await shop.stock()).toBe(3);
  });
});

describe("refund webhooks", () => {
  it("need a valid signature, and ignore refunds we didn't start", async () => {
    const o = await needsRefundOrder();
    await refund(o.code);
    const raw = JSON.stringify({ event: "refund.processed", data: { id: 1, transaction_reference: o.reference } });
    expect((await shop.webhook(raw, { signature: "00" })).statusCode).toBe(401);
    expect((await shop.webhook(raw, { signature: null })).statusCode).toBe(401);
    expect((await refundRow(o.code))[0]).toMatchObject({ status: "pending" });

    expect((await refundEvent("refund.processed", "bvunknown00000000000000")).statusCode).toBe(200);
    expect((await shop.webhook(JSON.stringify({ event: "refund.processed", data: {} }))).statusCode).toBe(200);
    expect((await refundRow(o.code))[0]).toMatchObject({ status: "pending" });
  });

  it("moves a never-confirmed refund to pending when Paystack says it is processing", async () => {
    const o = await needsRefundOrder();
    t.gateway.failRefund = true;
    await refund(o.code); // Paystack might actually have received it before the connection dropped
    expect((await refundRow(o.code))[0]).toMatchObject({ status: "requested" });
    await refundEvent("refund.processing", o.reference);
    expect((await refundRow(o.code))[0]).toMatchObject({ status: "pending" });
  });
});
