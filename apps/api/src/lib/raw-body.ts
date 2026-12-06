import type { FastifyInstance } from "fastify";

declare module "fastify" {
  interface FastifyRequest {
    rawBody?: Buffer;
  }
}

/**
 * Webhook signatures cover the exact bytes sent, so keep them next to the parsed
 * body. Call inside an encapsulated plugin: it replaces the JSON parser for that
 * context only.
 */
export function keepRawBody(hook: FastifyInstance) {
  hook.addContentTypeParser("application/json", { parseAs: "buffer" }, (req, body, done) => {
    req.rawBody = body as Buffer;
    try {
      done(null, (body as Buffer).length ? JSON.parse((body as Buffer).toString("utf8")) : {});
    } catch (err) {
      done(Object.assign(err as Error, { statusCode: 400 }), undefined);
    }
  });
}
