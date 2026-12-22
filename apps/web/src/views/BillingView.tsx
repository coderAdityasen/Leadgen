import { useCallback, useEffect, useRef, useState } from "react";
import { apiRequest } from "../api.js";
import { useSession } from "../session.js";
import { apiErrorText, formatDate, formatINR } from "../format.js";
import { loadRazorpay, primaryColor, type RazorpaySuccess } from "../razorpay.js";
import type { BillingResponse, BillingSummary, OrderResponse, Plan } from "../types.js";
import { useToasts, ToastStack } from "../components/Toast.js";
import {
  ConfirmModal,
  ErrorBox,
  PageLoading,
  PaymentsTable,
  StateBadge,
  cardClass,
} from "../components/BillingParts.js";
import { CreditMeter, planCreditsLabel } from "../components/CreditMeter.js";
import { AGENCY_NAME, AGENCY_SUPPORT_EMAIL, PRODUCT_NAME } from "../components/Brand.js";

const POLL_MS = 3000;
const POLL_MAX = 20; // ~60s
// An auto-pay subscription set up before monthly payments: the owner can switch it off here.
const CANCELLABLE = new Set(["active", "authenticated", "pending"]);
const DAY = 86_400_000;
const RENEW_SOON_DAYS = 5;

function isPaidUp(b: BillingSummary) {
  return b.state === "active" || b.state === "exempt";
}

function daysLeft(iso: string | null): number | null {
  if (!iso) return null;
  const t = Date.parse(iso);
  return Number.isFinite(t) ? Math.ceil((t - Date.now()) / DAY) : null;
}

export function BillingView() {
  const { reloadMe } = useSession();
  const { toasts, push, dismiss } = useToasts();
  const [data, setData] = useState<BillingResponse | null>(null);
  const [loadError, setLoadError] = useState<string | null>(null);
  const [busyPlanId, setBusyPlanId] = useState<string | null>(null);
  const [activating, setActivating] = useState(false);
  const [activationTimedOut, setActivationTimedOut] = useState(false);
  const [confirmPlan, setConfirmPlan] = useState<Plan | null>(null);
  const [confirmCancel, setConfirmCancel] = useState(false);
  const [cancelling, setCancelling] = useState(false);
  const [actionError, setActionError] = useState<string | null>(null);
  const pollTimer = useRef<number | null>(null);
  const mounted = useRef(true);
  const paidUntilBefore = useRef<string | null>(null);

  const load = useCallback(async () => {
    try {
      const res = await apiRequest<BillingResponse>("/api/v1/billing");
      if (!mounted.current) return null;
      setData(res);
      setLoadError(null);
      return res;
    } catch (err) {
      if (mounted.current) setLoadError(apiErrorText(err, "Could not load billing."));
      return null;
    }
  }, []);

  useEffect(() => {
    mounted.current = true;
    void load();
    return () => {
      mounted.current = false;
      if (pollTimer.current) window.clearTimeout(pollTimer.current);
    };
  }, [load]);

  const stopPolling = () => {
    if (pollTimer.current) window.clearTimeout(pollTimer.current);
    pollTimer.current = null;
  };

  /** The payment went through but /verify did not confirm it: wait for the webhook to add the month. */
  const startPolling = () => {
    stopPolling();
    setActivating(true);
    setActivationTimedOut(false);
    let tries = 0;
    const tick = async () => {
      tries += 1;
      const res = await load();
      if (!mounted.current) return;
      if (res && res.billing.paidUntil !== paidUntilBefore.current && isPaidUp(res.billing)) {
        setActivating(false);
        push("success", `Payment received. Paid until ${formatDate(res.billing.paidUntil)}.`);
        void reloadMe();
        return;
      }
      if (tries >= POLL_MAX) {
        setActivating(false);
        setActivationTimedOut(true);
        void reloadMe();
        return;
      }
      pollTimer.current = window.setTimeout(tick, POLL_MS);
    };
    pollTimer.current = window.setTimeout(tick, POLL_MS);
  };

  const onPaid = async (resp: RazorpaySuccess) => {
    setActionError(null);
    let confirmed: BillingSummary | null = null;
    try {
      const verified = await apiRequest<{ billing: BillingSummary }>("/api/v1/billing/verify", {
        method: "POST",
        body: JSON.stringify(resp),
      });
      confirmed = verified.billing;
    } catch (err) {
      if (mounted.current) setActionError(apiErrorText(err, "Could not verify the payment."));
    }
    await load();
    void reloadMe();
    if (!mounted.current) return;
    setBusyPlanId(null);
    if (confirmed && confirmed.paidUntil !== paidUntilBefore.current) {
      push("success", `Payment successful. Paid until ${formatDate(confirmed.paidUntil)}.`);
    } else {
      startPolling();
    }
  };

  const openCheckout = async (order: OrderResponse) => {
    try {
      await loadRazorpay();
    } catch (err) {
      setBusyPlanId(null);
      setActionError((err as Error).message);
      return;
    }
    const Razorpay = window.Razorpay;
    if (!Razorpay) {
      setBusyPlanId(null);
      setActionError("Could not load Razorpay Checkout.");
      return;
    }
    const rzp = new Razorpay({
      key: order.keyId,
      order_id: order.orderId,
      amount: order.amountPaise,
      currency: order.currency,
      name: `${PRODUCT_NAME} by ${AGENCY_NAME}`,
      description: `${order.planName} · ${order.periodDays} days`,
      prefill: order.prefill,
      theme: { color: primaryColor() },
      handler: async (resp) => {
        await onPaid(resp);
      },
      modal: {
        ondismiss: () => {
          if (!mounted.current) return;
          setBusyPlanId(null);
          push("info", "Checkout closed — no payment was made.");
        },
      },
    });
    rzp.open();
  };

  const pay = async (plan: Plan) => {
    setConfirmPlan(null);
    setActionError(null);
    setActivationTimedOut(false);
    setBusyPlanId(plan.id);
    paidUntilBefore.current = data?.billing.paidUntil ?? null;
    try {
      // Warm the script while the server creates the order.
      void loadRazorpay().catch(() => {});
      const order = await apiRequest<OrderResponse>("/api/v1/billing/order", {
        method: "POST",
        body: JSON.stringify({ planId: plan.id }),
      });
      await openCheckout(order);
    } catch (err) {
      setBusyPlanId(null);
      setActionError(apiErrorText(err, "Could not start the payment."));
    }
  };

  const cancelAutoPay = async () => {
    setCancelling(true);
    setActionError(null);
    try {
      const res = await apiRequest<{ billing: BillingSummary }>("/api/v1/billing/cancel", { method: "POST" });
      setData((d) => (d ? { ...d, billing: res.billing } : d));
      push("success", "Auto-pay turned off. Your paid time is kept; pay here each month from now on.");
      void reloadMe();
    } catch (err) {
      setActionError(apiErrorText(err, "Could not turn off auto-pay."));
    } finally {
      setCancelling(false);
      setConfirmCancel(false);
    }
  };

  if (!data && loadError) {
    return (
      <div className="view-container animate-fade-in space-y-4">
        <ErrorBox onRetry={() => void load()}>{loadError}</ErrorBox>
      </div>
    );
  }
  if (!data) return <PageLoading text="Loading billing…" />;

  const { billing, plans, razorpayEnabled, payments, aiCredits } = data;
  const sortedPlans = [...plans].sort((a, b) => a.position - b.position);
  const subStatus = billing.subscription?.status ?? null;
  const hasAutoPay = !!subStatus && CANCELLABLE.has(subStatus);
  const left = daysLeft(billing.paidUntil);
  const renewSoon = billing.state === "active" && left !== null && left <= RENEW_SOON_DAYS;
  const newPaidUntil = (p: Plan) => {
    const base = Math.max(Date.parse(billing.paidUntil ?? "") || 0, Date.now());
    return new Date(base + p.periodDays * DAY).toISOString();
  };

  return (
    <div className="view-container animate-fade-in space-y-6">
      <ToastStack toasts={toasts} onDismiss={dismiss} />
      <div className="view-header">
        <h1 className="text-3xl font-extrabold tracking-tight text-slate-900 dark:text-white m-0">Plans &amp; Billing</h1>
        <p className="text-base text-slate-500 dark:text-slate-400 mt-1 mb-0">
          Pay month by month — no auto-debit. Come back here before your paid time ends and pay for the next month.
        </p>
      </div>

      {actionError && <ErrorBox>{actionError}</ErrorBox>}

      {activating && (
        <div className="p-4 rounded-xl bg-indigo-50 dark:bg-indigo-950/40 border border-indigo-200 dark:border-indigo-900 text-indigo-800 dark:text-indigo-200 text-sm flex items-center gap-3" role="status">
          <span className="inline-block w-4 h-4 border-2 border-indigo-600 border-t-transparent rounded-full animate-spin" />
          Payment received — confirming with Razorpay…
        </div>
      )}
      {activationTimedOut && (
        <div className="p-4 rounded-xl bg-amber-50 dark:bg-amber-950/40 border border-amber-200 dark:border-amber-900 text-amber-800 dark:text-amber-200 text-sm" role="status">
          Payment received, but confirmation is taking longer than usual. It will be added automatically — refresh this page
          in a few minutes. If it isn't, write to {AGENCY_SUPPORT_EMAIL} with your Razorpay payment ID.
        </div>
      )}

      {billing.state !== "exempt" && (billing.state === "grace" || billing.state === "expired" || renewSoon) && (
        <div
          className={`p-4 rounded-xl border text-sm ${
            billing.state === "expired"
              ? "bg-rose-50 dark:bg-rose-950/40 border-rose-200 dark:border-rose-900 text-rose-800 dark:text-rose-200"
              : "bg-amber-50 dark:bg-amber-950/40 border-amber-200 dark:border-amber-900 text-amber-800 dark:text-amber-200"
          }`}
          role="status"
        >
          {billing.state === "expired" ? (
            <>
              <strong>Your paid time has ended.</strong> WhatsApp messages are paused until you pay for the next month below.
            </>
          ) : billing.state === "grace" ? (
            <>
              <strong>Payment due.</strong> Your paid time ended on {formatDate(billing.paidUntil)}; sending continues until{" "}
              {formatDate(billing.graceEndsAt)}. Pay below to keep it running.
            </>
          ) : (
            <>
              <strong>
                {left !== null && left <= 1 ? "Your month ends tomorrow." : `Your month ends in ${left} days.`}
              </strong>{" "}
              Pay for the next month now — it is added after {formatDate(billing.paidUntil)}, so you lose no days.
            </>
          )}
        </div>
      )}

      {/* Current status */}
      <section className={`${cardClass} !p-6 space-y-5`}>
        <div className="flex flex-wrap items-center justify-between gap-3">
          <h2 className="text-lg font-bold text-slate-900 dark:text-white m-0">Current status</h2>
          <StateBadge state={billing.state} />
        </div>
        {billing.state === "exempt" ? (
          <p className="text-sm text-slate-600 dark:text-slate-300 m-0">Your account is not billed. Nothing to pay.</p>
        ) : (
          <>
            <dl className="grid grid-cols-1 sm:grid-cols-2 lg:grid-cols-4 gap-4 m-0">
              <Stat label="Plan" value={billing.plan ? billing.plan.name : "No plan yet"} />
              <Stat label="Price" value={billing.plan ? `${formatINR(billing.plan.pricePaise)} / ${billing.plan.periodDays} days` : "—"} />
              <Stat
                label="Paid until"
                value={
                  billing.paidUntil
                    ? `${formatDate(billing.paidUntil)}${left !== null && left > 0 ? ` · ${left} day${left === 1 ? "" : "s"} left` : ""}`
                    : "Not paid yet"
                }
              />
              <Stat label="Next payment due" value={billing.paidUntil ? formatDate(billing.paidUntil) : "Now"} />
            </dl>
            {!billing.canSend && (
              <p className="text-sm text-rose-600 dark:text-rose-400 m-0">
                WhatsApp messages are not being sent until a payment is made.
              </p>
            )}
            {hasAutoPay && (
              <div className="flex flex-wrap items-center justify-between gap-3 rounded-xl border border-slate-200 bg-slate-50 p-4 text-sm text-slate-600 dark:border-slate-800 dark:bg-slate-800/40 dark:text-slate-300">
                <span>
                  An older Razorpay <strong>auto-pay</strong> is still switched on for this account. You can turn it off and pay
                  here each month instead — your paid time is kept.
                </span>
                <button type="button" className="btn btn-danger btn-sm shrink-0" onClick={() => setConfirmCancel(true)}>
                  Turn off auto-pay
                </button>
              </div>
            )}
          </>
        )}
        <div className="border-t border-slate-100 pt-4 dark:border-slate-800">
          <h3 className="m-0 mb-2 text-xs font-bold uppercase tracking-wider text-slate-500 dark:text-slate-400">AI replies this month</h3>
          <CreditMeter credits={aiCredits} />
        </div>
      </section>

      {/* Plans */}
      {billing.state === "exempt" ? null : (
        <section className="space-y-4">
          <div className="flex flex-wrap items-end justify-between gap-2">
            <h2 className="text-lg font-bold text-slate-900 dark:text-white m-0">Choose a plan and pay for a month</h2>
            <p className="m-0 text-xs text-slate-500 dark:text-slate-400">One-time payment by UPI, card or net banking. Nothing is charged automatically.</p>
          </div>
          {!razorpayEnabled && (
            <div className="p-4 rounded-xl bg-amber-50 dark:bg-amber-950/40 border border-amber-200 dark:border-amber-900 text-amber-800 dark:text-amber-200 text-sm">
              Online payment is not set up yet — contact your admin at {AGENCY_SUPPORT_EMAIL}.
            </div>
          )}
          {sortedPlans.length === 0 ? (
            <div className="empty-state">No plans are available right now. Contact your admin.</div>
          ) : (
            <div className="grid grid-cols-1 md:grid-cols-2 xl:grid-cols-3 gap-4">
              {sortedPlans.map((p) => {
                const isCurrent = billing.plan?.id === p.id;
                const label = isCurrent
                  ? billing.state === "active"
                    ? `Pay ${formatINR(p.pricePaise)} for next month`
                    : `Pay ${formatINR(p.pricePaise)} & reactivate`
                  : billing.plan
                    ? `Switch & pay ${formatINR(p.pricePaise)}`
                    : `Pay ${formatINR(p.pricePaise)} & start`;
                return (
                  <div
                    key={p.id}
                    className={`${cardClass} !p-6 flex flex-col gap-4 ${
                      isCurrent ? "ring-2 ring-indigo-500 border-indigo-300 dark:border-indigo-700" : ""
                    }`}
                  >
                    <div className="flex items-start justify-between gap-2">
                      <h3 className="text-lg font-bold text-slate-900 dark:text-white m-0 min-w-0 break-words">{p.name}</h3>
                      {isCurrent && <span className="badge badge-stage shrink-0">Your plan</span>}
                    </div>
                    <div>
                      <span className="text-3xl font-extrabold text-slate-900 dark:text-white">{formatINR(p.pricePaise)}</span>
                      <span className="text-sm text-slate-500 dark:text-slate-400">
                        {" "}
                        / {p.periodDays === 30 ? "month" : `${p.periodDays} days`}
                      </span>
                    </div>
                    {p.description && <p className="text-sm text-slate-600 dark:text-slate-300 m-0">{p.description}</p>}
                    <ul className="text-sm text-slate-700 dark:text-slate-300 space-y-1.5 m-0 p-0 list-none">
                      <li className="flex gap-2">
                        <span className="text-indigo-600 dark:text-indigo-400" aria-hidden>
                          ✦
                        </span>
                        <span className="font-semibold">{planCreditsLabel(p.aiCredits)}</span>
                      </li>
                      {p.features.map((f, i) => (
                        <li key={i} className="flex gap-2">
                          <span className="text-emerald-600 dark:text-emerald-400" aria-hidden>
                            ✓
                          </span>
                          <span>{f}</span>
                        </li>
                      ))}
                    </ul>
                    <div className="mt-auto pt-2">
                      <button
                        type="button"
                        className={`btn w-full ${isCurrent || !billing.plan ? "btn-primary" : "btn-secondary"}`}
                        disabled={!razorpayEnabled || busyPlanId !== null || activating}
                        onClick={() => setConfirmPlan(p)}
                      >
                        {busyPlanId === p.id ? "Opening checkout…" : label}
                      </button>
                    </div>
                  </div>
                );
              })}
            </div>
          )}
        </section>
      )}

      {/* Payment history */}
      <section className={`${cardClass} !p-6 space-y-4`}>
        <h2 className="text-lg font-bold text-slate-900 dark:text-white m-0">Payment history</h2>
        <PaymentsTable payments={payments} />
      </section>

      <p className="m-0 text-center text-xs text-slate-500 dark:text-slate-400">
        Questions about a payment? Write to{" "}
        <a href={`mailto:${AGENCY_SUPPORT_EMAIL}`} className="font-semibold text-indigo-600 no-underline hover:underline dark:text-indigo-400">
          {AGENCY_SUPPORT_EMAIL}
        </a>
        .
      </p>

      {confirmPlan && (
        <ConfirmModal
          title={`Pay for ${confirmPlan.name}`}
          confirmLabel={`Pay ${formatINR(confirmPlan.pricePaise)}`}
          message={
            <>
              <p className="m-0">
                You pay <strong>{formatINR(confirmPlan.pricePaise)}</strong> once for <strong>{confirmPlan.periodDays} days</strong>.
                Nothing is charged automatically later.
              </p>
              <p className="m-0">
                Paid until: <strong>{formatDate(newPaidUntil(confirmPlan))}</strong>
                {billing.paidUntil && Date.parse(billing.paidUntil) > Date.now() ? (
                  <> (added after your current {formatDate(billing.paidUntil)})</>
                ) : null}
                .
              </p>
              {billing.plan && billing.plan.id !== confirmPlan.id && (
                <p className="m-0">Your plan changes to {confirmPlan.name} as soon as the payment is done.</p>
              )}
            </>
          }
          onCancel={() => setConfirmPlan(null)}
          onConfirm={() => void pay(confirmPlan)}
        />
      )}

      {confirmCancel && (
        <ConfirmModal
          title="Turn off auto-pay?"
          danger
          busy={cancelling}
          confirmLabel="Turn off auto-pay"
          message={
            <p className="m-0">
              Your plan stays active until <strong>{formatDate(billing.paidUntil)}</strong>. After that, pay here for each new month.
            </p>
          }
          onCancel={() => setConfirmCancel(false)}
          onConfirm={() => void cancelAutoPay()}
        />
      )}
    </div>
  );
}

function Stat({ label, value }: { label: string; value: string }) {
  return (
    <div>
      <dt className="text-xs font-bold text-slate-500 dark:text-slate-400 uppercase tracking-wider">{label}</dt>
      <dd className="m-0 mt-1 text-sm font-semibold text-slate-900 dark:text-white">{value}</dd>
    </div>
  );
}
