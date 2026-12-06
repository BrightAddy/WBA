import { randomUUID } from "node:crypto";
import { sql } from "drizzle-orm";
import { approve, makeProduct, post, resetDb, send, signUpSeller, PAYSTACK_SECRET, type setupTestApp } from "./helpers.ts";
import { paystackSignature } from "../src/modules/payments/service.ts";

export type T = Awaited<ReturnType<typeof setupTestApp>>;

/** A live store with one hoodie (stock 3, GH₵85) and one delivery zone (GH₵15). */
export async function openShop(t: T, opts: { stock?: number } = {}) {
  await resetDb(t.db);
  t.sender.sent.clear();
  t.notifier.sent.length = 0;
  t.customer.sent.length = 0;
  t.gateway.charges.clear();
  t.gateway.initCalls.length = 0;
  t.gateway.failInitialize = false;
  t.gateway.failVerify = false;
  t.customer.fail = false;

  const kofi = await signUpSeller(t.app, t.sender, "0241234567", "kofi-thrift");
  await approve(t.db, "kofi-thrift");
  const p = await makeProduct(t.app, kofi, { title: "Carhartt hoodie", variants: [{ size: "M", stock: opts.stock ?? 3 }] });
  const zone = (await send(t.app, "PUT", "/api/seller/delivery/zones", kofi, { zones: [{ name: "Madina", feePesewas: 1500 }] })).json().zones[0] as { id: string };
  const variantId = p.variants[0]!.id;

  const place = async (o: object = {}, qty = 2) => {
    const r = await post(t.app, "/api/stores/kofi-thrift/orders", {
      items: [{ variantId, quantity: qty }],
      fulfilment: "delivery",
      zoneId: zone.id,
      clientToken: randomUUID(),
      customerName: "Esi Mensah",
      customerPhone: "0201112233",
      addressText: "House 12, Palm Street",
      ...o,
    });
    if (r.statusCode !== 201) throw new Error(`place failed: ${r.body}`);
    return r.json().order as { code: string; totalPesewas: number };
  };

  const pay = async (code: string) => {
    const r = await post(t.app, `/api/stores/kofi-thrift/orders/${code}/pay`, {});
    return { res: r, ...(r.statusCode === 200 ? (r.json() as { authorizationUrl: string; reference: string }) : { authorizationUrl: "", reference: "" }) };
  };

  /** Place + start payment; returns the reference Paystack would call back with. */
  const placeAndPay = async (o: object = {}, qty = 2) => {
    const order = await place(o, qty);
    const { reference } = await pay(order.code);
    return { ...order, reference };
  };

  const chargeBody = (reference: string, over: { amount?: number; currency?: string; id?: number; event?: string } = {}) => {
    const c = t.gateway.charges.get(reference);
    return JSON.stringify({
      event: over.event ?? "charge.success",
      data: {
        id: over.id ?? Number(c?.transactionId ?? 1),
        reference,
        amount: over.amount ?? c?.amountPesewas ?? 0,
        currency: over.currency ?? c?.currency ?? "GHS",
        status: "success",
      },
    });
  };

  const webhook = (raw: string, opts: { signWith?: string; signature?: string | null } = {}) =>
    t.app.inject({
      method: "POST",
      url: "/api/webhooks/paystack",
      payload: raw,
      headers: {
        "content-type": "application/json",
        ...(opts.signature !== null && { "x-paystack-signature": opts.signature ?? paystackSignature(opts.signWith ?? PAYSTACK_SECRET, raw) }),
      },
    });

  /** Provider marks it paid, and its (correctly signed) webhook arrives. */
  const payFully = async (reference: string) => {
    t.gateway.settle(reference);
    return webhook(chargeBody(reference));
  };

  const row = async (code: string) =>
    (await t.db.execute(sql`SELECT * FROM orders WHERE code = ${code}`)).rows[0] as Record<string, unknown>;
  const stock = async () =>
    ((await t.db.execute(sql`SELECT stock FROM product_variants WHERE id = ${variantId}`)).rows[0] as { stock: number }).stock;
  const events = async (code: string) =>
    (await t.db.execute(sql`SELECT e.from_status, e.to_status, e.actor, e.note FROM order_events e JOIN orders o ON o.id = e.order_id WHERE o.code = ${code} ORDER BY e.created_at, e.id`)).rows as {
      from_status: string | null;
      to_status: string;
      actor: string;
      note: string | null;
    }[];
  const paymentEvents = async () => (await t.db.execute(sql`SELECT outcome, source FROM payment_events ORDER BY created_at`)).rows as { outcome: string; source: string }[];
  const audit = async () => (await t.db.execute(sql`SELECT action FROM audit_log ORDER BY created_at`)).rows.map((r) => (r as { action: string }).action);

  return { kofi, variantId, zone, place, pay, placeAndPay, chargeBody, webhook, payFully, row, stock, events, paymentEvents, audit };
}
