import { useEffect, useMemo, useState } from "react";
import { Link, useParams, useSearchParams } from "react-router";
import { useMutation, useQuery } from "@tanstack/react-query";
import { formatCedis, formatGhanaPhone, type PlacedOrder } from "@beavance/shared";
import { api, RequestError } from "../../lib/api.ts";
import { Button } from "../../components/ui.tsx";
import { ReceiptCard, ReceiptRow, ReceiptTotal, TearLine } from "./Receipt.tsx";
import { useStore } from "./StoreShell.tsx";

const payKey = (code: string) => `beavance.pay.${code}`;

function minutesLeft(iso: string | null | undefined, now: number) {
  if (!iso) return null;
  return Math.max(0, Math.ceil((Date.parse(iso) - now) / 60_000));
}

/**
 * Shown from what the server returned at checkout, kept in sessionStorage.
 * There's deliberately no public lookup by code: an order holds a name and an address.
 * Payment state is the exception, and it needs the reference that started the payment.
 */
export function OrderPlaced() {
  const { store, slug } = useStore();
  const { code = "" } = useParams();
  const [search] = useSearchParams();
  const order = useMemo<PlacedOrder | null>(() => {
    try {
      const raw = sessionStorage.getItem(`beavance.order.${code}`);
      return raw ? (JSON.parse(raw) as PlacedOrder) : null;
    } catch {
      return null;
    }
  }, [code]);

  // Paystack sends the customer back with ?reference=…; fall back to what we saved when payment started.
  const reference = useMemo(() => {
    const fromUrl = search.get("reference") ?? search.get("trxref");
    if (fromUrl) return fromUrl;
    try {
      return sessionStorage.getItem(payKey(code));
    } catch {
      return null;
    }
  }, [search, code]);

  const status = useQuery({
    queryKey: ["payment", slug, code, reference],
    queryFn: () => api.paymentStatus(slug, code, reference!),
    enabled: Boolean(reference),
    // Poll until it settles; stop on paid or cancelled.
    refetchInterval: (q) => (q.state.data && q.state.data.status !== "pending" ? false : 3000),
    retry: 1,
  });
  const state = !reference ? "unpaid" : status.data?.status ?? (status.isError ? "unknown" : "checking");

  const [now, setNow] = useState(() => Date.now());
  useEffect(() => {
    const t = setInterval(() => setNow(Date.now()), 15_000);
    return () => clearInterval(t);
  }, []);
  const left = minutesLeft(order?.expiresAt, now);

  const pay = useMutation({
    mutationFn: () => api.payOrder(slug, code),
    onSuccess: (p) => {
      try {
        sessionStorage.setItem(payKey(code), p.reference);
      } catch {
        /* ignore */
      }
      window.location.assign(p.authorizationUrl);
    },
  });

  const heading = {
    paid: "Payment received",
    cancelled: "Order cancelled",
  }[state as string] ?? (state === "checking" || state === "pending" ? "Confirming payment" : "Order placed");

  return (
    <main className="mx-auto max-w-lg px-4 py-12 sm:px-8 sm:py-20">
      <p className="font-display text-sm font-bold tracking-tight text-muted">{heading}</p>
      <h1 className="mt-1 font-display text-[clamp(3rem,16vw,5.5rem)] font-extrabold leading-none tracking-[-0.05em]">{code}</h1>

      <div className="mt-5 max-w-[42ch] text-lg text-muted text-pretty" aria-live="polite">
        {state === "paid" ? (
          <p>{store.name} has your order and will message you on WhatsApp as it moves. Keep this code handy.</p>
        ) : state === "cancelled" ? (
          <p>This order wasn't paid in time, or was cancelled, so the items were released. If you did pay, message {store.name} with this code and you'll be refunded.</p>
        ) : state === "checking" || state === "pending" ? (
          <p>Approve the MoMo prompt on your phone if you haven't yet. This page updates by itself as soon as the payment lands.</p>
        ) : (
          <p>
            Your order is held for you
            {left !== null ? (left > 0 ? ` for about ${left} more minute${left === 1 ? "" : "s"}` : ", but the time to pay is up") : ""}. Pay with MoMo to confirm it.
          </p>
        )}
      </div>

      {(state === "unpaid" || state === "pending" || state === "unknown") && (
        <div className="mt-6">
          <Button onClick={() => pay.mutate()} busy={pay.isPending} className="w-full sm:w-auto">
            {state === "pending" ? "Open payment page again" : `Pay${order ? ` ${formatCedis(order.totalPesewas)}` : ""} with MoMo`}
          </Button>
          {pay.error && (
            <p className="mt-3 text-sm text-danger">{pay.error instanceof RequestError ? pay.error.message : "Couldn't start the payment. Try again."}</p>
          )}
        </div>
      )}

      {order && (
        <div className="mt-10">
          <ReceiptCard>
            <ul className="space-y-2.5 pb-1">
              {order.items.map((i, n) => (
                <li key={n} className="flex items-baseline justify-between gap-4 text-[15px]">
                  <span className="min-w-0">
                    <span className="block truncate">
                      {i.quantity > 1 && <span className="tabular-nums opacity-60">{i.quantity} × </span>}
                      {i.title}
                    </span>
                    {i.label && i.label !== "Standard" && <span className="text-sm opacity-60">{i.label}</span>}
                  </span>
                  <span className="tabular-nums">{formatCedis(i.lineTotalPesewas)}</span>
                </li>
              ))}
            </ul>
            <TearLine />
            <ReceiptRow label="Items" value={formatCedis(order.subtotalPesewas)} />
            <ReceiptRow
              label={order.fulfilment === "pickup" ? "Pickup" : `Delivery · ${order.zoneName ?? ""}`}
              value={order.deliveryFeePesewas === 0 ? "Free" : formatCedis(order.deliveryFeePesewas)}
            />
            <TearLine />
            <ReceiptTotal value={formatCedis(order.totalPesewas)} />
          </ReceiptCard>
          <p className="mt-5 text-sm text-muted">
            For {order.customerName}, {formatGhanaPhone(order.customerPhone)}.
          </p>
        </div>
      )}

      <Link to={`/${slug}`} className="mt-10 inline-flex h-12 items-center rounded-md border border-line-strong bg-raised px-6 hover:border-fg">
        Back to {store.name}
      </Link>
    </main>
  );
}
