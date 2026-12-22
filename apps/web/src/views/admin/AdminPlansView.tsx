import { useCallback, useEffect, useState } from "react";
import { apiRequest } from "../../api.js";
import { useSession } from "../../session.js";
import { apiErrorText, formatINR } from "../../format.js";
import type { Plan } from "../../types.js";
import { IconPencil, IconPlus } from "../../components/icons.js";
import { Toggle } from "../../components/Toggle.js";
import { useToasts, ToastStack } from "../../components/Toast.js";
import { ErrorBox, Modal, NotAuthorized, PageLoading, cardClass, fieldClass } from "../../components/BillingParts.js";
import { planCreditsLabel } from "../../components/CreditMeter.js";

export function AdminPlansView() {
  const { me } = useSession();
  if (!me) return <PageLoading />;
  if (me.role !== "superadmin") return <NotAuthorized />;
  return <AdminPlans />;
}

function featuresFromText(text: string): string[] {
  return text
    .split("\n")
    .map((l) => l.trim())
    .filter(Boolean);
}

function AdminPlans() {
  const { toasts, push, dismiss } = useToasts();
  const [plans, setPlans] = useState<Plan[] | null>(null);
  const [razorpayEnabled, setRazorpayEnabled] = useState(true);
  const [error, setError] = useState<string | null>(null);
  const [creating, setCreating] = useState(false);
  const [editing, setEditing] = useState<Plan | null>(null);

  const load = useCallback(async () => {
    try {
      const res = await apiRequest<{ items: Plan[]; razorpayEnabled: boolean }>("/api/v1/admin/plans");
      setPlans([...res.items].sort((a, b) => a.position - b.position));
      setRazorpayEnabled(res.razorpayEnabled);
      setError(null);
    } catch (err) {
      setError(apiErrorText(err, "Could not load plans."));
    }
  }, []);

  useEffect(() => {
    void load();
  }, [load]);

  return (
    <div className="view-container animate-fade-in space-y-6">
      <ToastStack toasts={toasts} onDismiss={dismiss} />
      <div className="view-header flex flex-col md:flex-row md:items-start justify-between gap-4">
        <div className="min-w-0">
          <h1 className="text-3xl font-extrabold tracking-tight text-slate-900 dark:text-white m-0">Plans</h1>
          <p className="text-base text-slate-500 dark:text-slate-400 mt-1 mb-0">
            Plans clients pay for one month at a time (a one-time Razorpay payment — no auto-pay). Price, AI replies and days can be
            changed any time; changes apply from the client's next payment.
          </p>
        </div>
        <button
          type="button"
          className="btn btn-primary btn-sm inline-flex shrink-0 items-center gap-1.5 whitespace-nowrap"
          onClick={() => setCreating(true)}
        >
          <IconPlus size={14} /> New plan
        </button>
      </div>

      {!razorpayEnabled && (
        <div className="p-4 rounded-xl bg-amber-50 dark:bg-amber-950/40 border border-amber-200 dark:border-amber-900 text-amber-800 dark:text-amber-200 text-sm">
          Razorpay keys are not set on the server (RAZORPAY_KEY_ID / RAZORPAY_KEY_SECRET), so clients cannot pay online yet.
          You can still extend a client's paid time by hand from the client page.
        </div>
      )}

      {error && <ErrorBox onRetry={() => void load()}>{error}</ErrorBox>}

      {plans === null ? (
        !error && <PageLoading text="Loading plans…" />
      ) : plans.length === 0 ? (
        <div className="empty-state">No plans yet. Create the first one.</div>
      ) : (
        <div className="grid grid-cols-1 md:grid-cols-2 xl:grid-cols-3 gap-4">
          {plans.map((p) => (
            <div key={p.id} className={`${cardClass} !p-6 flex flex-col gap-3 ${p.active ? "" : "opacity-70"}`}>
              <div className="flex items-start justify-between gap-2">
                <div className="min-w-0">
                  <h3 className="text-lg font-bold text-slate-900 dark:text-white m-0 break-words">{p.name}</h3>
                  <div className="text-xs text-slate-500 dark:text-slate-400 mt-0.5">Shown in position {p.position + 1}</div>
                </div>
                <span className={`badge shrink-0 ${p.active ? "badge-success" : "badge-gray"}`}>{p.active ? "Active" : "Hidden"}</span>
              </div>
              <div>
                <span className="text-2xl font-extrabold text-slate-900 dark:text-white">{formatINR(p.pricePaise)}</span>
                <span className="text-sm text-slate-500 dark:text-slate-400"> / {p.periodDays} days</span>
              </div>
              <div className="flex flex-wrap gap-2">
                <span className="badge badge-stage">{planCreditsLabel(p.aiCredits)}</span>
                <span className="badge badge-gray">One-time payment</span>
              </div>
              {p.description && <p className="text-sm text-slate-600 dark:text-slate-300 m-0">{p.description}</p>}
              {p.features.length > 0 && (
                <ul className="text-sm text-slate-700 dark:text-slate-300 space-y-1 m-0 pl-5 list-disc">
                  {p.features.map((f, i) => (
                    <li key={i}>{f}</li>
                  ))}
                </ul>
              )}
              <div className="mt-auto pt-2">
                <button
                  type="button"
                  className="btn btn-secondary btn-sm inline-flex items-center gap-1.5"
                  onClick={() => setEditing(p)}
                >
                  <IconPencil size={14} /> Edit plan
                </button>
              </div>
            </div>
          ))}
        </div>
      )}

      {creating && (
        <PlanModal
          onClose={() => setCreating(false)}
          onSaved={() => {
            setCreating(false);
            push("success", "Plan created.");
            void load();
          }}
        />
      )}
      {editing && (
        <PlanModal
          plan={editing}
          onClose={() => setEditing(null)}
          onSaved={() => {
            setEditing(null);
            push("success", "Plan saved.");
            void load();
          }}
        />
      )}
    </div>
  );
}

function FormError({ text }: { text: string | null }) {
  if (!text) return null;
  return (
    <div role="alert" className="mb-4 rounded-lg border border-rose-200 bg-rose-50 p-3 text-sm text-rose-700 dark:border-rose-900 dark:bg-rose-950/40 dark:text-rose-300">
      {text}
    </div>
  );
}

/** Create a plan, or edit one (every field, including the price, can change). */
function PlanModal({ plan, onClose, onSaved }: { plan?: Plan; onClose: () => void; onSaved: () => void }) {
  const [name, setName] = useState(plan?.name ?? "");
  const [price, setPrice] = useState(plan ? String(plan.pricePaise / 100) : "");
  const [periodDays, setPeriodDays] = useState(String(plan?.periodDays ?? 30));
  const [unlimitedAi, setUnlimitedAi] = useState((plan?.aiCredits ?? 0) < 0);
  const [aiCredits, setAiCredits] = useState(String(plan && plan.aiCredits > 0 ? plan.aiCredits : plan ? 0 : 500));
  const [description, setDescription] = useState(plan?.description ?? "");
  const [features, setFeatures] = useState(plan?.features.join("\n") ?? "");
  const [active, setActive] = useState(plan?.active ?? true);
  const [position, setPosition] = useState(String((plan?.position ?? 0) + 1));
  const [error, setError] = useState<string | null>(null);
  const [saving, setSaving] = useState(false);

  const submit = async (e: React.FormEvent) => {
    e.preventDefault();
    setError(null);
    const rupees = Number(price);
    const pricePaise = Math.round(rupees * 100);
    if (!Number.isFinite(rupees) || pricePaise < 100) return setError("Price must be at least ₹1.");
    const days = Number(periodDays);
    if (!Number.isInteger(days) || days < 1 || days > 366) return setError("Days per payment must be a whole number from 1 to 366.");
    const credits = unlimitedAi ? -1 : Number(aiCredits);
    if (!Number.isInteger(credits) || credits < -1) return setError("AI replies must be a whole number (0 = no AI).");
    const pos = Number(position) - 1;
    if (plan && (!Number.isInteger(pos) || pos < 0)) return setError("Position must be 1 or more.");
    setSaving(true);
    try {
      const payload = {
        name: name.trim(),
        description: description.trim(),
        pricePaise,
        periodDays: days,
        aiCredits: credits,
        features: featuresFromText(features),
        ...(plan ? { active, position: pos } : {}),
      };
      await apiRequest(plan ? `/api/v1/admin/plans/${encodeURIComponent(plan.id)}` : "/api/v1/admin/plans", {
        method: plan ? "PATCH" : "POST",
        body: JSON.stringify(payload),
      });
      onSaved();
    } catch (err) {
      setError(apiErrorText(err, plan ? "Could not save the plan." : "Could not create the plan."));
    } finally {
      setSaving(false);
    }
  };

  return (
    <Modal title={plan ? `Edit ${plan.name}` : "New plan"} onClose={onClose} wide>
      <FormError text={error} />
      <form onSubmit={submit} className="flex flex-col gap-4">
        <div className="grid grid-cols-1 gap-4 sm:grid-cols-3">
          <label className={`${fieldClass} sm:col-span-3`}>
            Plan name *
            <input type="text" required autoFocus value={name} onChange={(e) => setName(e.target.value)} placeholder="e.g. Starter" />
          </label>
          <label className={fieldClass}>
            Price (₹) *
            <input type="number" required min={1} step="0.01" value={price} onChange={(e) => setPrice(e.target.value)} placeholder="499" />
          </label>
          <label className={fieldClass}>
            Days per payment *
            <input type="number" required min={1} max={366} step={1} value={periodDays} onChange={(e) => setPeriodDays(e.target.value)} />
          </label>
          <label className={fieldClass}>
            AI replies / month
            <input
              type="number"
              min={0}
              step={1}
              value={unlimitedAi ? "" : aiCredits}
              placeholder={unlimitedAi ? "Unlimited" : "0"}
              disabled={unlimitedAi}
              onChange={(e) => setAiCredits(e.target.value)}
            />
          </label>
        </div>
        <div className="flex flex-col gap-2 rounded-lg border border-slate-200 bg-slate-50 p-3 dark:border-slate-700 dark:bg-slate-800/60">
          <Toggle label="Unlimited AI replies" checked={unlimitedAi} onChange={setUnlimitedAi} />
          <p className="m-0 text-xs text-slate-500 dark:text-slate-400">
            One AI credit = one reply drafted by the AI. Credits reset on the 1st of every month. 0 means the plan has no AI. You
            can give a single client extra credits from their client page.
          </p>
        </div>
        <label className={fieldClass}>
          Description
          <textarea rows={2} value={description} onChange={(e) => setDescription(e.target.value)} />
        </label>
        <label className={fieldClass}>
          Features (one per line)
          <textarea rows={4} value={features} onChange={(e) => setFeatures(e.target.value)} placeholder={"Unlimited leads\nSequences with images"} />
        </label>
        {plan && (
          <div className="grid grid-cols-1 items-end gap-4 sm:grid-cols-2">
            <label className={fieldClass}>
              Position on the Billing page
              <input type="number" min={1} step={1} value={position} onChange={(e) => setPosition(e.target.value)} />
            </label>
            <div className="pb-2">
              <Toggle label="Active (clients can buy it)" checked={active} onChange={setActive} />
            </div>
          </div>
        )}
        {plan && plan.pricePaise !== Math.round(Number(price) * 100) && Number(price) >= 1 && (
          <p className="m-0 rounded-lg border border-amber-200 bg-amber-50 p-3 text-xs text-amber-800 dark:border-amber-900 dark:bg-amber-950/40 dark:text-amber-200">
            New price {formatINR(Math.round(Number(price) * 100))} applies from each client's next payment. Time already paid is not
            affected.
          </p>
        )}
        <div className="flex justify-end gap-3 pt-1">
          <button type="button" className="btn btn-secondary btn-sm" onClick={onClose}>
            Cancel
          </button>
          <button type="submit" className="btn btn-primary btn-sm" disabled={saving}>
            {saving ? "Saving…" : plan ? "Save plan" : "Create plan"}
          </button>
        </div>
      </form>
    </Modal>
  );
}
