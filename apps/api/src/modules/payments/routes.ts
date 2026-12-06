import type { FastifyInstance } from "fastify";
import { z } from "zod";
import { fromZod } from "../../lib/errors.ts";
import { keepRawBody } from "../../lib/raw-body.ts";
import { DevGateway, type PaymentGateway } from "./gateway.ts";
import { paystackSignature } from "./service.ts";

const orderParams = z.object({ slug: z.string().min(1).max(40), code: z.string().min(4).max(12) });
const statusQuery = z.object({ reference: z.string().min(8).max(100) });

function parse<T extends z.ZodType>(schema: T, value: unknown): z.output<T> {
  const r = schema.safeParse(value);
  if (!r.success) throw fromZod(r.error);
  return r.data;
}

export async function paymentRoutes(app: FastifyInstance, opts: { gateway: PaymentGateway; webhookSecret: string }) {
  /* Customer side: start paying, then poll for the result. */

  app.post(
    "/stores/:slug/orders/:code/pay",
    { config: { rateLimit: { max: 20, timeWindow: "10 minutes" } } },
    async (req) => {
      const { slug, code } = parse(orderParams, req.params);
      return app.payments.start(slug, code);
    },
  );

  app.get(
    "/stores/:slug/orders/:code/payment",
    { config: { rateLimit: { max: 60, timeWindow: "1 minute" } } },
    async (req, reply) => {
      const { slug, code } = parse(orderParams, req.params);
      const { reference } = parse(statusQuery, req.query);
      reply.header("Cache-Control", "no-store");
      return app.payments.status(slug, code, reference);
    },
  );

  /* Paystack's webhook. Authenticated by x-paystack-signature over the raw bytes, not by cookie or Origin. */
  await app.register(
    async (hook) => {
      keepRawBody(hook);
      hook.post("/paystack", async (req, reply) => {
        if (!req.rawBody) return reply.code(401).send({ ok: false });
        const r = await app.payments.handleWebhook(req.rawBody, req.headers["x-paystack-signature"] as string | undefined, req.body);
        if (r.status === 401) return reply.code(401).send({ ok: false });
        return reply.send({ ok: true });
      });
    },
    { prefix: "/webhooks" },
  );

  /* Local dev only: with no Paystack key, "pay" from a stub page that fires a correctly signed webhook. */
  if (opts.gateway instanceof DevGateway) {
    const dev = opts.gateway;
    app.get("/dev/pay/:reference", async (req, reply) => {
      const { reference } = req.params as { reference: string };
      const c = dev.charges.get(reference);
      if (!c) return reply.code(404).send("Unknown reference (the API restarted since this payment began?)");
      const ghs = (c.amountPesewas / 100).toFixed(2);
      return reply.type("text/html").send(
        `<!doctype html><meta name=viewport content="width=device-width"><title>Dev payment</title>
<body style="font:16px system-ui;max-width:28rem;margin:4rem auto;padding:0 1rem">
<h1>Dev payment</h1><p>No Paystack key is set, so this stands in for MoMo. <b>GHS ${ghs}</b> for ${reference}.</p>
<form method=post action="/api/dev/pay/${reference}"><button style="font:inherit;padding:.6rem 1.2rem">Simulate successful payment</button></form></body>`,
      );
    });
    app.post("/dev/pay/:reference", async (req, reply) => {
      const { reference } = req.params as { reference: string };
      const c = dev.charges.get(reference);
      if (!c) return reply.code(404).send("Unknown reference");
      dev.settle(reference);
      const raw = JSON.stringify({
        event: "charge.success",
        data: { id: Number(c.transactionId), reference, amount: c.amountPesewas, currency: c.currency, status: "success" },
      });
      await app.inject({
        method: "POST",
        url: "/api/webhooks/paystack",
        payload: raw,
        headers: { "content-type": "application/json", "x-paystack-signature": paystackSignature(opts.webhookSecret, raw) },
      });
      return reply.redirect(`${c.callbackUrl}?reference=${reference}`);
    });
  }
}
