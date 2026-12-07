import { useState, type FormEvent } from "react";
import { useMutation, useQuery, useQueryClient } from "@tanstack/react-query";
import { formatCedis, formatGhanaPhone, type AdminRefundDto } from "@beavance/shared";
import { api, RequestError } from "../../lib/api.ts";
import { Button } from "../../components/ui.tsx";

const STATUS: Record<AdminRefundDto["status"], { label: string; tone: string }> = {
  requested: { label: "Not sent yet", tone: "bg-gold/40" },
  pending: { label: "With Paystack", tone: "bg-gold/40" },
  processed: { label: "Refunded", tone: "bg-lime/60" },
  failed: { label: "Failed", tone: "bg-sunken text-danger" },
};

const when = new Intl.DateTimeFormat("en-GH", { dateStyle: "medium", timeStyle: "short" });

export function Refunds() {
  const qc = useQueryClient();
  const q = useQuery({ queryKey: ["admin-refunds"], queryFn: api.adminRefunds, refetchInterval: 30_000 });
  const refresh = () => void qc.invalidateQueries({ queryKey: ["admin-refunds"] });

  return (
    <main className="mx-auto max-w-4xl px-5 pb-24 pt-8 sm:px-8 sm:pt-12">
      <h1 className="font-display text-[2.25rem] font-bold leading-[1.02] tracking-[-0.035em] sm:text-[2.75rem]">Refunds</h1>
      <p className="mt-3 max-w-[60ch] text-muted">
        Money goes back to the customer's MoMo wallet through Paystack, always the order's full total, and only when you start it. A paid order that hasn't left the seller yet is
        cancelled and restocked as part of the refund.
      </p>

      {q.isPending ? (
        <div className="mt-8 h-40 animate-pulse rounded-lg bg-sunken" aria-busy />
      ) : q.isError ? (
        <p className="mt-8 text-muted">
          {q.error instanceof RequestError && q.error.status === 403 ? "This account isn't an admin." : "Couldn't load refunds. Check your connection and reload."}
        </p>
      ) : (
        <>
          <section className="mt-10" aria-labelledby="awaiting">
            <h2 id="awaiting" className="font-display text-xl font-bold tracking-tight">
              Needs a refund {q.data.awaiting.length > 0 && <span className="ml-1 rounded-full bg-accent px-2 py-0.5 text-sm text-accent-fg">{q.data.awaiting.length}</span>}
            </h2>
            {q.data.awaiting.length === 0 ? (
              <p className="mt-3 text-muted">Nothing waiting. Customers who paid for something we couldn't supply show up here.</p>
            ) : (
              <ul className="mt-4 space-y-4">
                {q.data.awaiting.map((a) => (
                  <RefundForm key={a.orderCode} orderCode={a.orderCode} amount={a.amountPesewas} onDone={refresh}>
                    <p className="text-sm text-muted">
                      {a.storeName} · {a.customerName}, {formatGhanaPhone(a.customerPhone)}
                    </p>
                    <p className="mt-1 text-sm text-muted">{a.why}</p>
                  </RefundForm>
                ))}
              </ul>
            )}
          </section>

          <section className="mt-12" aria-labelledby="manual">
            <h2 id="manual" className="font-display text-xl font-bold tracking-tight">
              Refund a paid order
            </h2>
            <ManualRefund onDone={refresh} />
          </section>

          <section className="mt-12" aria-labelledby="history">
            <h2 id="history" className="font-display text-xl font-bold tracking-tight">
              History
            </h2>
            {q.data.refunds.length === 0 ? (
              <p className="mt-3 text-muted">No refunds yet.</p>
            ) : (
              <ul className="mt-4 space-y-3">
                {q.data.refunds.map((r) => (
                  <HistoryRow key={r.id} r={r} onDone={refresh} />
                ))}
              </ul>
            )}
          </section>
        </>
      )}
    </main>
  );
}

function RefundForm({ orderCode, amount, onDone, children }: { orderCode: string; amount: number; onDone: () => void; children: React.ReactNode }) {
  const [reason, setReason] = useState("");
  const [confirming, setConfirming] = useState(false);
  const go = useMutation({
    mutationFn: () => api.adminRefund(orderCode, reason.trim()),
    onSuccess: () => {
      setConfirming(false);
      setReason("");
      onDone();
    },
    onError: () => onDone(), // a "saved but not sent" failure still created a record
  });
  const err = go.error instanceof RequestError ? go.error.message : go.error ? "Something went wrong. Check History before trying again." : null;
  const valid = reason.trim().length >= 3;

  function submit(e: FormEvent) {
    e.preventDefault();
    if (!valid) return;
    if (!confirming) return setConfirming(true);
    go.mutate();
  }

  return (
    <li className="rounded-lg border border-line-strong bg-raised p-5">
      <div className="flex flex-wrap items-baseline gap-x-3">
        <span className="font-display text-xl font-extrabold tracking-tight">{orderCode}</span>
        <span className="tabular-nums font-semibold">{formatCedis(amount)}</span>
      </div>
      <div className="mt-1">{children}</div>
      <form onSubmit={submit} className="mt-4 flex flex-wrap items-center gap-3">
        <input
          value={reason}
          onChange={(e) => {
            setReason(e.target.value);
            setConfirming(false);
          }}
          placeholder="Reason (kept in the audit log)"
          maxLength={300}
          aria-label={`Reason for refunding ${orderCode}`}
          className="h-10 min-w-0 flex-1 rounded-md border border-line-strong bg-bg px-3 text-[15px]"
        />
        <Button type="submit" className="!h-10" disabled={!valid} busy={go.isPending}>
          {confirming ? `Send ${formatCedis(amount)} back` : "Refund"}
        </Button>
        {confirming && (
          <Button type="button" variant="quiet" onClick={() => setConfirming(false)}>
            Not yet
          </Button>
        )}
      </form>
      {err && <p className="mt-3 text-sm text-danger">{err}</p>}
    </li>
  );
}

function ManualRefund({ onDone }: { onDone: () => void }) {
  const [code, setCode] = useState("");
  const [reason, setReason] = useState("");
  const [confirming, setConfirming] = useState(false);
  const go = useMutation({
    mutationFn: () => api.adminRefund(code.trim().toUpperCase(), reason.trim()),
    onSuccess: () => {
      setConfirming(false);
      setCode("");
      setReason("");
      onDone();
    },
    onError: () => onDone(),
  });
  const err = go.error instanceof RequestError ? go.error.message : null;
  const valid = code.trim().length >= 4 && reason.trim().length >= 3;

  return (
    <form
      className="mt-4 flex flex-wrap items-center gap-3 rounded-lg border border-line-strong bg-raised p-5"
      onSubmit={(e) => {
        e.preventDefault();
        if (!valid) return;
        if (!confirming) return setConfirming(true);
        go.mutate();
      }}
    >
      <input
        value={code}
        onChange={(e) => {
          setCode(e.target.value);
          setConfirming(false);
        }}
        placeholder="Order code"
        maxLength={12}
        aria-label="Order code"
        className="h-10 w-32 rounded-md border border-line-strong bg-bg px-3 font-mono text-[15px] uppercase"
      />
      <input
        value={reason}
        onChange={(e) => {
          setReason(e.target.value);
          setConfirming(false);
        }}
        placeholder="Reason"
        maxLength={300}
        aria-label="Reason"
        className="h-10 min-w-0 flex-1 rounded-md border border-line-strong bg-bg px-3 text-[15px]"
      />
      <Button type="submit" className="!h-10" disabled={!valid} busy={go.isPending}>
        {confirming ? "Cancel order and refund" : "Refund"}
      </Button>
      {confirming && (
        <Button type="button" variant="quiet" onClick={() => setConfirming(false)}>
          Not yet
        </Button>
      )}
      <p className="w-full text-sm text-muted">Works until the seller marks the order out for delivery. It cancels the order, puts the items back in stock and refunds the full total.</p>
      {err && <p className="w-full text-sm text-danger">{err}</p>}
    </form>
  );
}

function HistoryRow({ r, onDone }: { r: AdminRefundDto; onDone: () => void }) {
  const retry = useMutation({ mutationFn: () => api.adminRetryRefund(r.id), onSettled: onDone });
  const st = STATUS[r.status];
  const canRetry = r.status === "requested" || r.status === "failed";
  return (
    <li className="rounded-lg border border-line bg-raised p-4">
      <div className="flex flex-wrap items-center gap-x-3 gap-y-1">
        <span className="font-display text-lg font-extrabold tracking-tight">{r.orderCode}</span>
        <span className="tabular-nums">{formatCedis(r.amountPesewas)}</span>
        <span className={`rounded-full px-2.5 py-0.5 text-xs font-medium ${st.tone}`}>{st.label}</span>
        <span className="ml-auto text-sm text-muted">{when.format(new Date(r.createdAt))}</span>
      </div>
      <p className="mt-1 text-sm text-muted">
        {r.storeName} · {r.customerName}, {formatGhanaPhone(r.customerPhone)} · {r.reason}
      </p>
      {r.failureNote && r.status !== "processed" && <p className="mt-1 text-sm text-danger">{r.failureNote}</p>}
      {canRetry && (
        <div className="mt-3">
          <Button variant="secondary" className="!h-9" busy={retry.isPending} onClick={() => retry.mutate()}>
            {r.status === "requested" ? "Resend to Paystack" : "Try again"}
          </Button>
          {retry.error instanceof RequestError && <span className="ml-3 text-sm text-danger">{retry.error.message}</span>}
        </div>
      )}
    </li>
  );
}
