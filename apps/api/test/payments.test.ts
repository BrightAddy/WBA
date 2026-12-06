import { afterAll, beforeAll, beforeEach, describe, expect, it } from "vitest";
import { post, send, setupTestApp } from "./helpers.ts";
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

const settle = () => new Promise((r) => setTimeout(r, 15)); // notifications are fire-and-forget

describe("starting a payment", () => {
  it("asks Paystack for exactly the server's total, in GHS pesewas, and stores the reference", async () => {
    const o = await shop.place();
    const { res, authorizationUrl, reference } = await shop.pay(o.code);
    expect(res.statusCode).toBe(200);
    expect(authorizationUrl).toBe(`https://checkout.test/${reference}`);
    expect(reference).toMatch(/^bv[0-9a-f]{24}$/);

    expect(t.gateway.initCalls).toHaveLength(1);
    expect(t.gateway.initCalls[0]).toMatchObject({
      reference,
      amountPesewas: 18500,
      currency: "GHS",
      callbackUrl: `http://localhost:5173/kofi-thrift/order/${o.code}`,
      metadata: { order_code: o.code },
    });
    expect(t.gateway.initCalls[0]!.email).toBe("233201112233@pay.example.com");
    expect(await shop.row(o.code)).toMatchObject({ payment_ref: reference, payment_provider: "paystack", payment_url: authorizationUrl, status: "pending_payment" });
  });

  it("returns the same link when asked again, and never opens a second charge", async () => {
    const o = await shop.place();
    const a = await shop.pay(o.code);
    const b = await shop.pay(o.code);
    expect(b.reference).toBe(a.reference);
    expect(b.authorizationUrl).toBe(a.authorizationUrl);
    expect(t.gateway.initCalls).toHaveLength(1);
  });

  it("opens one charge even when the customer double-taps", async () => {
    const o = await shop.place();
    const rs = await Promise.all(Array.from({ length: 6 }, () => shop.pay(o.code)));
    expect(t.gateway.initCalls).toHaveLength(1);
    for (const r of rs) expect([200, 409]).toContain(r.res.statusCode);
    expect(rs.some((r) => r.res.statusCode === 200)).toBe(true);
  });

  it("releases the claim when Paystack is down, so the customer can try again", async () => {
    const o = await shop.place();
    t.gateway.failInitialize = true;
    const down = await shop.pay(o.code);
    expect(down.res.statusCode).toBe(502);
    expect(down.res.json().error.code).toBe("payment_unavailable");
    expect(await shop.row(o.code)).toMatchObject({ payment_ref: null, payment_url: null });
    t.gateway.failInitialize = false;
    expect((await shop.pay(o.code)).res.statusCode).toBe(200);
  });

  it("refuses unknown, paid and cancelled orders", async () => {
    expect((await shop.pay("ZZZZZZ")).res.statusCode).toBe(404);
    const paid = await shop.placeAndPay({}, 1);
    await shop.payFully(paid.reference);
    const again = await shop.pay(paid.code);
    expect(again.res.statusCode).toBe(409);
    expect(again.res.json().error.code).toBe("already_paid");

    const o = await shop.place({}, 1);
    const id = (await shop.row(o.code)).id as string;
    expect((await post(t.app, `/api/seller/orders/${id}/cancel`, {}, shop.kofi)).statusCode).toBe(204);
    expect((await shop.pay(o.code)).res.json().error.code).toBe("order_cancelled");
  });
});

describe("the Paystack webhook", () => {
  it("rejects a missing, wrong or tampered signature and changes nothing", async () => {
    const o = await shop.placeAndPay();
    t.gateway.settle(o.reference);
    const raw = shop.chargeBody(o.reference);

    expect((await shop.webhook(raw, { signature: null })).statusCode).toBe(401);
    expect((await shop.webhook(raw, { signature: "deadbeef" })).statusCode).toBe(401);
    expect((await shop.webhook(raw, { signWith: "sk_test_someone_else" })).statusCode).toBe(401);

    // Signed over one body, delivered with another (e.g. a lower amount edited in transit).
    const { paystackSignature } = await import("../src/modules/payments/service.ts");
    const forged = shop.chargeBody(o.reference, { amount: 100 });
    expect((await shop.webhook(forged, { signature: paystackSignature("sk_test_unit", raw) })).statusCode).toBe(401);

    expect(await shop.row(o.code)).toMatchObject({ status: "pending_payment", paid_at: null });
    expect(await shop.paymentEvents()).toHaveLength(0);
    expect(t.notifier.sent).toHaveLength(0);
  });

  it("marks the order paid and tells the seller and the customer, once", async () => {
    const o = await shop.placeAndPay();
    expect((await shop.payFully(o.reference)).statusCode).toBe(200);
    await settle();

    expect(await shop.row(o.code)).toMatchObject({ status: "paid" });
    expect((await shop.row(o.code)).paid_at).toBeTruthy();
    expect(await shop.events(o.code)).toEqual([
      { from_status: null, to_status: "pending_payment", actor: "customer", note: "Placed on the storefront" },
      { from_status: "pending_payment", to_status: "paid", actor: "system", note: "Payment confirmed by Paystack" },
    ]);
    expect(t.notifier.sent).toHaveLength(1);
    expect(t.notifier.sent[0]).toMatchObject({ to: "+233241234567", code: o.code, totalPesewas: 18500, itemCount: 2, customerName: "Esi Mensah" });
    expect(t.customer.kinds(o.code)).toEqual(["paid"]);
    expect(t.customer.sent[0]).toMatchObject({ to: "+233201112233", windowOpen: false });
    expect(await shop.paymentEvents()).toEqual([{ outcome: "paid", source: "webhook" }]);
    expect(await shop.stock()).toBe(1); // stock was taken at placement and stays taken
  });

  it("survives a replayed webhook: no second notice, no second event, no status regression", async () => {
    const o = await shop.placeAndPay();
    const raw = shop.chargeBody(o.reference);
    t.gateway.settle(o.reference);
    expect((await shop.webhook(raw)).statusCode).toBe(200);

    // The seller moves on; a late replay must not drag the order back to "paid".
    const id = (await shop.row(o.code)).id as string;
    expect((await post(t.app, `/api/seller/orders/${id}/status`, { status: "preparing" }, shop.kofi)).statusCode).toBe(204);

    for (let i = 0; i < 3; i++) expect((await shop.webhook(raw)).statusCode).toBe(200);
    await settle();
    expect(await shop.row(o.code)).toMatchObject({ status: "preparing" });
    expect(t.notifier.sent).toHaveLength(1);
    expect(t.customer.kinds(o.code)).toEqual(["paid", "preparing"]);
    expect(await shop.paymentEvents()).toEqual([{ outcome: "paid", source: "webhook" }]);
    expect((await shop.events(o.code)).filter((e) => e.to_status === "paid")).toHaveLength(1);
  });

  it("handles the same webhook arriving concurrently", async () => {
    const o = await shop.placeAndPay();
    const raw = shop.chargeBody(o.reference);
    t.gateway.settle(o.reference);
    const rs = await Promise.all(Array.from({ length: 8 }, () => shop.webhook(raw)));
    expect(rs.every((r) => r.statusCode === 200)).toBe(true);
    await settle();
    expect(t.notifier.sent).toHaveLength(1);
    expect(await shop.paymentEvents()).toHaveLength(1);
  });

  it("refuses a tampered amount: the order stays unpaid and the attempt is recorded", async () => {
    const o = await shop.placeAndPay(); // GH₵185
    // The provider's own record says only GH₵1.00 was charged.
    t.gateway.settle(o.reference, { amountPesewas: 100 });
    expect((await shop.webhook(shop.chargeBody(o.reference))).statusCode).toBe(200);
    await settle();

    expect(await shop.row(o.code)).toMatchObject({ status: "pending_payment", paid_at: null });
    expect(await shop.paymentEvents()).toEqual([{ outcome: "rejected_mismatch", source: "webhook" }]);
    expect(await shop.audit()).toEqual(["payment.rejected_mismatch"]);
    expect(t.notifier.sent).toHaveLength(0);
    expect(t.customer.sent).toHaveLength(0);
  });

  it("refuses when the webhook body claims a different amount than the order, even if verify looks right", async () => {
    const o = await shop.placeAndPay();
    t.gateway.settle(o.reference);
    await shop.webhook(shop.chargeBody(o.reference, { amount: 18499 }));
    expect(await shop.row(o.code)).toMatchObject({ status: "pending_payment" });
    expect(await shop.paymentEvents()).toEqual([{ outcome: "rejected_mismatch", source: "webhook" }]);
  });

  it("refuses a different currency and an overpayment", async () => {
    const usd = await shop.placeAndPay({}, 1);
    t.gateway.settle(usd.reference, { currency: "USD" });
    await shop.webhook(shop.chargeBody(usd.reference));
    expect(await shop.row(usd.code)).toMatchObject({ status: "pending_payment" });

    const over = await shop.placeAndPay({}, 1);
    t.gateway.settle(over.reference, { amountPesewas: over.totalPesewas + 1 });
    await shop.webhook(shop.chargeBody(over.reference));
    expect(await shop.row(over.code)).toMatchObject({ status: "pending_payment" });

    expect((await shop.paymentEvents()).map((e) => e.outcome)).toEqual(["rejected_mismatch", "rejected_mismatch"]);
    expect(t.notifier.sent).toHaveLength(0);
  });

  it("trusts Paystack's verify call over the webhook's own claim of success", async () => {
    const o = await shop.placeAndPay();
    // Webhook says success, but the provider still shows the charge as pending.
    expect((await shop.webhook(shop.chargeBody(o.reference))).statusCode).toBe(200);
    expect(await shop.row(o.code)).toMatchObject({ status: "pending_payment" });
    expect(await shop.paymentEvents()).toHaveLength(0);

    // The real confirmation later is not blocked by the earlier bogus one.
    t.gateway.settle(o.reference);
    await shop.webhook(shop.chargeBody(o.reference));
    expect(await shop.row(o.code)).toMatchObject({ status: "paid" });
  });

  it("returns 5xx when Paystack can't be reached, so Paystack retries, and the retry works", async () => {
    const o = await shop.placeAndPay();
    t.gateway.settle(o.reference);
    t.gateway.failVerify = true;
    expect((await shop.webhook(shop.chargeBody(o.reference))).statusCode).toBe(500);
    expect(await shop.row(o.code)).toMatchObject({ status: "pending_payment" });
    t.gateway.failVerify = false;
    expect((await shop.webhook(shop.chargeBody(o.reference))).statusCode).toBe(200);
    expect(await shop.row(o.code)).toMatchObject({ status: "paid" });
  });

  it("acknowledges unknown references and other event types without acting", async () => {
    expect((await shop.webhook(JSON.stringify({ event: "charge.success", data: { id: 1, reference: "bvnope", amount: 100, currency: "GHS" } }))).statusCode).toBe(200);
    t.gateway.charges.set("bvghost000000000000000000", { status: "success", amountPesewas: 100, currency: "GHS", transactionId: "9", callbackUrl: "" });
    await shop.webhook(JSON.stringify({ event: "charge.success", data: { id: 9, reference: "bvghost000000000000000000", amount: 100, currency: "GHS" } }));
    expect(await shop.paymentEvents()).toEqual([{ outcome: "unknown_reference", source: "webhook" }]);

    const o = await shop.placeAndPay();
    t.gateway.settle(o.reference);
    expect((await shop.webhook(shop.chargeBody(o.reference, { event: "transfer.success" }))).statusCode).toBe(200);
    expect((await shop.webhook("{}")).statusCode).toBe(200);
    expect(await shop.row(o.code)).toMatchObject({ status: "pending_payment" });
  });

  it("is not blocked by the CSRF Origin check, since Paystack sends none", async () => {
    const r = await t.app.inject({ method: "POST", url: "/api/webhooks/paystack", payload: "{}", headers: { "content-type": "application/json" } });
    expect(r.statusCode).toBe(401); // rejected for the signature, not for the Origin
    expect(r.json().error).toBeUndefined();
  });
});

describe("payment status for the return page", () => {
  it("needs the reference that started the payment", async () => {
    const o = await shop.placeAndPay();
    const url = `/api/stores/kofi-thrift/orders/${o.code}/payment`;
    expect((await t.app.inject({ method: "GET", url: `${url}?reference=${o.reference}` })).json()).toEqual({ status: "pending" });
    expect((await t.app.inject({ method: "GET", url: `${url}?reference=bvwrongreference0000000000` })).statusCode).toBe(404);
    expect((await t.app.inject({ method: "GET", url })).statusCode).toBe(400);
  });

  it("settles a payment whose webhook never arrived, once", async () => {
    const o = await shop.placeAndPay();
    t.gateway.settle(o.reference); // paid at the provider; no webhook delivered
    const url = `/api/stores/kofi-thrift/orders/${o.code}/payment?reference=${o.reference}`;
    expect((await t.app.inject({ method: "GET", url })).json()).toEqual({ status: "paid" });
    await settle();
    expect(t.notifier.sent).toHaveLength(1);

    // The webhook finally shows up: recognised as already handled.
    await shop.webhook(shop.chargeBody(o.reference));
    await t.app.inject({ method: "GET", url });
    await settle();
    expect(t.notifier.sent).toHaveLength(1);
    expect(await shop.paymentEvents()).toEqual([{ outcome: "paid", source: "verify" }]);
  });
});

describe("races", () => {
  it("never leaves a paid order cancelled, or a cancelled order's stock lost, when payment and cancel collide", async () => {
    for (let i = 0; i < 6; i++) {
      shop = await openShop(t, { stock: 5 });
      const o = await shop.placeAndPay({}, 2);
      const id = (await shop.row(o.code)).id as string;
      t.gateway.settle(o.reference);
      const [hook, cancel] = await Promise.all([
        shop.webhook(shop.chargeBody(o.reference)),
        post(t.app, `/api/seller/orders/${id}/cancel`, {}, shop.kofi),
      ]);
      expect(hook.statusCode).toBe(200);
      const status = (await shop.row(o.code)).status;
      if (cancel.statusCode === 204) {
        // Cancel won: money arrived for a cancelled order, so it is flagged for refund and the stock stays released.
        expect(status).toBe("cancelled");
        expect(await shop.audit()).toContain("payment.needs_refund");
        expect(await shop.stock()).toBe(5);
      } else {
        expect(cancel.statusCode).toBe(409);
        expect(status).toBe("paid");
        expect(await shop.stock()).toBe(3);
      }
    }
  });

  it("keeps the fulfilment route behind seller auth", async () => {
    const o = await shop.placeAndPay();
    const id = (await shop.row(o.code)).id as string;
    expect((await post(t.app, `/api/seller/orders/${id}/status`, { status: "preparing" })).statusCode).toBe(401);
    expect((await send(t.app, "GET", "/api/seller/orders", shop.kofi)).json().orders[0].expiresAt).toBeTruthy();
  });
});

describe("local dev gateway (no Paystack key)", () => {
  it("pays through the stub page by firing a real, signed webhook", async () => {
    const d = await setupTestApp({ devGateway: true, env: { PAYSTACK_SECRET_KEY: "" } });
    try {
      const s = await openShop(d);
      const o = await s.place();
      const { authorizationUrl, reference } = await s.pay(o.code);
      expect(authorizationUrl).toBe(`http://localhost:3000/api/dev/pay/${reference}`);

      const page = await d.app.inject({ method: "GET", url: `/api/dev/pay/${reference}` });
      expect(page.statusCode).toBe(200);
      expect(page.body).toContain("GHS 185.00");

      // The form post carries no Origin header from the API's own page; it must still get through.
      const done = await d.app.inject({ method: "POST", url: `/api/dev/pay/${reference}` });
      expect(done.statusCode).toBe(302);
      expect(done.headers.location).toBe(`http://localhost:5173/kofi-thrift/order/${o.code}?reference=${reference}`);
      expect(await s.row(o.code)).toMatchObject({ status: "paid" });
      expect((await s.paymentEvents())[0]).toMatchObject({ outcome: "paid" });

      // The stub is not a way around signature checks on the real endpoint.
      const raw = JSON.stringify({ event: "charge.success", data: { id: 1, reference, amount: 1, currency: "GHS" } });
      const forged = await d.app.inject({ method: "POST", url: "/api/webhooks/paystack", payload: raw, headers: { "content-type": "application/json", "x-paystack-signature": "00" } });
      expect(forged.statusCode).toBe(401);
    } finally {
      await d.app.close();
      await d.pool.end();
    }
  });

  it("does not register the stub routes when a real gateway is in use", async () => {
    expect((await t.app.inject({ method: "GET", url: "/api/dev/pay/anything" })).statusCode).toBe(404);
  });
});

describe("production config", () => {
  it("refuses to boot without a Paystack key", async () => {
    const { loadEnv } = await import("../src/env.ts");
    const base = {
      NODE_ENV: "production",
      DATABASE_URL: "postgres://x:y@localhost/z",
      OTP_SECRET: "x".repeat(32),
      WHATSAPP_APP_SECRET: "a",
      WHATSAPP_VERIFY_TOKEN: "b",
      WHATSAPP_TOKEN: "c",
      WHATSAPP_PHONE_NUMBER_ID: "d",
    };
    expect(() => loadEnv(base)).toThrow(/PAYSTACK_SECRET_KEY/);
    expect(() => loadEnv({ ...base, PAYSTACK_SECRET_KEY: "sk_live_x" })).not.toThrow();
  });
});
