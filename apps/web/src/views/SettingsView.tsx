import { useEffect, useState } from "react";
import { apiRequest } from "../api.js";
import { WEEKDAY_SHORT, addHolidayDates, holidayLabel, removeHolidayDate, toggleWeekday, upcomingHolidays } from "../dripDays.js";

interface PolicyData {
  quietHoursEnabled: boolean;
  quietStart: string;
  quietEnd: string;
  dailyAutomatedCap: number;
  dailyManualCap: number;
  minAutomatedGapSeconds: number;
  minSameLeadGapSeconds: number;
  aiHourlyCap: number;
  maxCatchupAgeSeconds: number;
  optOutKeywords: string[];
  optInKeywords: string[];
  stopSequenceOnReply: boolean;
  automationRulesPaused?: boolean;
  defaultInboundSource?: string | null;
  nameFallback?: string;
  closedWeekdays?: number[];
  closedDates?: string[];
  dripsRetimed?: number;
  sendingKillSwitch: boolean;
  aiKillSwitch: boolean;
}

export function SettingsView() {
  const [policy, setPolicy] = useState<PolicyData | null>(null);
  const [loading, setLoading] = useState(true);
  const [saving, setSaving] = useState(false);
  const [error, setError] = useState<string | null>(null);
  const [success, setSuccess] = useState<string | null>(null);

  // Password change state
  const [currentPassword, setCurrentPassword] = useState("");
  const [nextPassword, setNextPassword] = useState("");
  const [pwdMsg, setPwdMsg] = useState<string | null>(null);
  const [pwdErr, setPwdErr] = useState<string | null>(null);
  const [pwdSubmitting, setPwdSubmitting] = useState(false);

  // W1: holiday date being typed / picked
  const [holidayInput, setHolidayInput] = useState("");
  const [holidayErr, setHolidayErr] = useState<string | null>(null);
  const [showPastHolidays, setShowPastHolidays] = useState(false);

  const loadPolicy = async () => {
    setLoading(true);
    try {
      const res = await apiRequest<PolicyData>("/api/v1/desk-policy");
      setPolicy(res);
    } catch (err: unknown) {
      setError((err as { message?: string }).message || "Failed to load desk policy");
    } finally {
      setLoading(false);
    }
  };

  const [sourceNames, setSourceNames] = useState<string[]>([]);
  useEffect(() => {
    apiRequest<{ items: { name: string }[] }>("/api/v1/lead-sources")
      .then((r) => setSourceNames(r.items.map((i) => i.name)))
      .catch(() => {});
  }, []);

  useEffect(() => {
    loadPolicy();
  }, []);

  const handleSavePolicy = async (e: React.FormEvent) => {
    e.preventDefault();
    if (!policy) return;
    setError(null);
    setSuccess(null);
    setSaving(true);
    try {
      const res = await apiRequest<PolicyData>("/api/v1/desk-policy", {
        method: "PUT",
        // Kill switches are env-driven on the server and ignored on PUT.
        body: JSON.stringify({ ...policy, sendingKillSwitch: undefined, aiKillSwitch: undefined, dripsRetimed: undefined }),
      });
      setPolicy(res);
      setSuccess(
        "Desk policy and safety guardrails saved successfully." +
          (res.dripsRetimed ? ` ${res.dripsRetimed} queued drip message${res.dripsRetimed === 1 ? "" : "s"} moved off your days off.` : "")
      );
      setTimeout(() => setSuccess(null), 3000);
    } catch (err: unknown) {
      setError((err as { message?: string }).message || "Failed to save policy");
    } finally {
      setSaving(false);
    }
  };

  const handleChangePassword = async (e: React.FormEvent) => {
    e.preventDefault();
    setPwdMsg(null);
    setPwdErr(null);
    setPwdSubmitting(true);
    try {
      await apiRequest("/api/v1/me/password", {
        method: "POST",
        body: JSON.stringify({ currentPassword, nextPassword }),
      });
      setPwdMsg("Password updated successfully. Other active sessions have been revoked.");
      setCurrentPassword("");
      setNextPassword("");
      setTimeout(() => setPwdMsg(null), 4000);
    } catch (err: unknown) {
      setPwdErr((err as { message?: string }).message || "Failed to update password");
    } finally {
      setPwdSubmitting(false);
    }
  };

  if (!loading && !policy) {
    return (
      <div className="view-container animate-fade-in space-y-4">
        <div className="p-4 rounded-xl bg-rose-50 dark:bg-rose-950/40 border border-rose-200 dark:border-rose-900 text-rose-700 dark:text-rose-300 text-sm">
          {error || "Failed to load desk policy"}
        </div>
        <button type="button" onClick={() => { setError(null); loadPolicy(); }} className="btn btn-secondary text-sm px-5 py-2.5 font-medium rounded-lg">
          Retry
        </button>
      </div>
    );
  }

  if (loading || !policy) {
    return (
      <div className="py-24 text-center text-slate-400 dark:text-slate-500">
        <div className="inline-block w-6 h-6 border-2 border-indigo-600 border-t-transparent rounded-full animate-spin mb-2" />
        <p className="text-sm">Loading policy settings...</p>
      </div>
    );
  }

  return (
    <div className="view-container animate-fade-in space-y-6">
      {/* View Header */}
      <div className="view-header flex flex-col md:flex-row md:items-center justify-between gap-4">
        <div>
          <h1 className="text-3xl font-extrabold tracking-tight text-slate-900 dark:text-white m-0">
            System Settings &amp; Desk Policy
          </h1>
          <p className="text-base text-slate-500 dark:text-slate-400 mt-1">
            Configure anti-ban guardrails, quiet hours, rate limits, kill switches, and operator security.
          </p>
        </div>
      </div>

      {error && (
        <div className="p-4 rounded-xl bg-rose-50 dark:bg-rose-950/40 border border-rose-200 dark:border-rose-900 text-rose-700 dark:text-rose-300 text-sm">
          {error}
        </div>
      )}

      {success && (
        <div className="p-4 rounded-xl bg-emerald-50 dark:bg-emerald-950/40 border border-emerald-200 dark:border-emerald-900 text-emerald-800 dark:text-emerald-300 text-sm">
          {success}
        </div>
      )}

      <form onSubmit={handleSavePolicy} className="space-y-6">
        {/* Anti-Ban & Quiet Hours Card */}
        <div className="card bg-white dark:bg-slate-900 border border-slate-200 dark:border-slate-800 rounded-xl p-6 shadow-sm space-y-5">
          <h2 className="text-lg font-bold text-slate-900 dark:text-white m-0">
            Quiet Hours Protection
          </h2>
          <p className="text-sm text-slate-500 dark:text-slate-400">
            Prevents messages from dispatching during overnight hours. Messages are rolled to the start of active hours.
          </p>

          <label className="flex items-center gap-3 cursor-pointer">
            <input
              type="checkbox"
              checked={policy.quietHoursEnabled}
              onChange={(e) => setPolicy({ ...policy, quietHoursEnabled: e.target.checked })}
              className="w-4 h-4 rounded text-indigo-600 focus:ring-indigo-500"
            />
            <span className="font-semibold text-sm text-slate-900 dark:text-white">
              Enable Quiet Hours Enforcer
            </span>
          </label>

          {policy.quietHoursEnabled && (
            <div className="grid grid-cols-1 sm:grid-cols-2 gap-4 pt-2">
              <div>
                <label className="text-xs font-bold text-slate-500 dark:text-slate-400 block mb-1.5 uppercase tracking-wider">
                  Quiet Window Start (Local Time)
                </label>
                <input
                  type="text"
                  placeholder="22:00"
                  value={policy.quietStart}
                  onChange={(e) => setPolicy({ ...policy, quietStart: e.target.value })}
                  className="w-full px-3.5 py-2.5 rounded-lg border border-slate-300 dark:border-slate-700 bg-white dark:bg-slate-800 text-slate-900 dark:text-white font-mono text-sm focus:outline-none focus:ring-2 focus:ring-indigo-500 transition-colors"
                />
              </div>

              <div>
                <label className="text-xs font-bold text-slate-500 dark:text-slate-400 block mb-1.5 uppercase tracking-wider">
                  Quiet Window End (Local Time)
                </label>
                <input
                  type="text"
                  placeholder="08:00"
                  value={policy.quietEnd}
                  onChange={(e) => setPolicy({ ...policy, quietEnd: e.target.value })}
                  className="w-full px-3.5 py-2.5 rounded-lg border border-slate-300 dark:border-slate-700 bg-white dark:bg-slate-800 text-slate-900 dark:text-white font-mono text-sm focus:outline-none focus:ring-2 focus:ring-indigo-500 transition-colors"
                />
              </div>
            </div>
          )}
        </div>

        {/* W1: Drip days off (weekly off + holidays) */}
        <div className="card bg-white dark:bg-slate-900 border border-slate-200 dark:border-slate-800 rounded-xl p-6 shadow-sm space-y-5">
          <h2 className="text-lg font-bold text-slate-900 dark:text-white m-0">Drip Days Off</h2>
          <p className="text-sm text-slate-500 dark:text-slate-400">
            Sequence (drip) messages are not sent on these days (desk timezone). They move to the next working morning.
            Your manual messages, scheduled messages and AI replies to customers who write in still go.
          </p>
          <div>
            <span className="text-xs font-bold text-slate-500 dark:text-slate-400 block mb-1.5 uppercase tracking-wider">Weekly off</span>
            <div className="flex flex-wrap gap-2">
              {WEEKDAY_SHORT.map((label, day) => {
                const on = (policy.closedWeekdays ?? []).includes(day);
                return (
                  <button
                    key={label}
                    type="button"
                    aria-pressed={on}
                    onClick={() => setPolicy({ ...policy, closedWeekdays: toggleWeekday(policy.closedWeekdays ?? [], day) })}
                    className={`px-3 py-1.5 rounded-lg text-sm font-medium border ${on ? "bg-rose-600 text-white border-rose-600" : "bg-white dark:bg-slate-800 text-slate-700 dark:text-slate-200 border-slate-300 dark:border-slate-700"}`}
                  >
                    {label}
                  </button>
                );
              })}
            </div>
          </div>
          <div>
            <span className="text-xs font-bold text-slate-500 dark:text-slate-400 block mb-1.5 uppercase tracking-wider">Holidays</span>
            <div className="flex flex-wrap gap-2 items-center">
              <input
                type="date"
                value={holidayInput}
                onChange={(e) => setHolidayInput(e.target.value)}
                className="px-3 py-2 rounded-lg border border-slate-300 dark:border-slate-700 bg-white dark:bg-slate-800 text-slate-900 dark:text-white text-sm"
              />
              <button
                type="button"
                className="btn btn-secondary text-sm px-4 py-2 rounded-lg"
                onClick={() => {
                  const r = addHolidayDates(policy.closedDates ?? [], holidayInput);
                  setHolidayErr(r.invalid.length ? `Not a date: ${r.invalid.join(", ")}` : null);
                  setPolicy({ ...policy, closedDates: r.dates });
                  setHolidayInput("");
                }}
              >
                Add holiday
              </button>
              {holidayErr && <span className="text-xs text-rose-600">{holidayErr}</span>}
            </div>
            <div className="flex flex-wrap gap-2 mt-3">
              {(showPastHolidays
                ? policy.closedDates ?? []
                : upcomingHolidays(policy.closedDates ?? [], new Date().toLocaleDateString("en-CA"))
              ).map((d) => (
                <span key={d} className="inline-flex items-center gap-1 px-2.5 py-1 rounded-full bg-amber-100 dark:bg-amber-900/40 text-amber-800 dark:text-amber-200 text-xs">
                  {holidayLabel(d)}
                  <button
                    type="button"
                    aria-label={`Remove ${d}`}
                    onClick={() => setPolicy({ ...policy, closedDates: removeHolidayDate(policy.closedDates ?? [], d) })}
                    className="ml-1 font-bold"
                  >
                    ×
                  </button>
                </span>
              ))}
              {(policy.closedDates ?? []).length === 0 && <span className="text-xs text-slate-400">No holidays added.</span>}
            </div>
            {(policy.closedDates ?? []).length > 0 && (
              <button type="button" className="text-xs text-indigo-600 mt-2" onClick={() => setShowPastHolidays(!showPastHolidays)}>
                {showPastHolidays ? "Hide past holidays" : "Show past holidays too"}
              </button>
            )}
          </div>
        </div>

        {/* Rate Limiting & Delays Card */}
        <div className="card bg-white dark:bg-slate-900 border border-slate-200 dark:border-slate-800 rounded-xl p-6 shadow-sm space-y-5">
          <h2 className="text-lg font-bold text-slate-900 dark:text-white m-0">
            Dispatch Caps &amp; Pacing Intervals
          </h2>
          <div className="grid grid-cols-1 sm:grid-cols-2 gap-4">
            <div>
              <label className="text-xs font-bold text-slate-500 dark:text-slate-400 block mb-1.5 uppercase tracking-wider">
                Daily Automated Cap (Messages / Day)
              </label>
              <input
                type="number"
                min={1}
                value={policy.dailyAutomatedCap}
                onChange={(e) => setPolicy({ ...policy, dailyAutomatedCap: Number(e.target.value) })}
                className="w-full px-3.5 py-2.5 rounded-lg border border-slate-300 dark:border-slate-700 bg-white dark:bg-slate-800 text-slate-900 dark:text-white font-mono text-sm focus:outline-none focus:ring-2 focus:ring-indigo-500 transition-colors"
              />
            </div>

            <div>
              <label className="text-xs font-bold text-slate-500 dark:text-slate-400 block mb-1.5 uppercase tracking-wider">
                Daily Manual Cap (Messages / Day)
              </label>
              <input
                type="number"
                min={1}
                value={policy.dailyManualCap}
                onChange={(e) => setPolicy({ ...policy, dailyManualCap: Number(e.target.value) })}
                className="w-full px-3.5 py-2.5 rounded-lg border border-slate-300 dark:border-slate-700 bg-white dark:bg-slate-800 text-slate-900 dark:text-white font-mono text-sm focus:outline-none focus:ring-2 focus:ring-indigo-500 transition-colors"
              />
            </div>

            <div>
              <label className="text-xs font-bold text-slate-500 dark:text-slate-400 block mb-1.5 uppercase tracking-wider">
                Min Automated Gap (Seconds between sends)
              </label>
              <input
                type="number"
                min={1}
                value={policy.minAutomatedGapSeconds}
                onChange={(e) => setPolicy({ ...policy, minAutomatedGapSeconds: Number(e.target.value) })}
                className="w-full px-3.5 py-2.5 rounded-lg border border-slate-300 dark:border-slate-700 bg-white dark:bg-slate-800 text-slate-900 dark:text-white font-mono text-sm focus:outline-none focus:ring-2 focus:ring-indigo-500 transition-colors"
              />
            </div>

            <div>
              <label className="text-xs font-bold text-slate-500 dark:text-slate-400 block mb-1.5 uppercase tracking-wider">
                Min Same-Lead Gap (Seconds between same contact)
              </label>
              <input
                type="number"
                min={1}
                value={policy.minSameLeadGapSeconds}
                onChange={(e) => setPolicy({ ...policy, minSameLeadGapSeconds: Number(e.target.value) })}
                className="w-full px-3.5 py-2.5 rounded-lg border border-slate-300 dark:border-slate-700 bg-white dark:bg-slate-800 text-slate-900 dark:text-white font-mono text-sm focus:outline-none focus:ring-2 focus:ring-indigo-500 transition-colors"
              />
            </div>
          </div>
        </div>

        {/* Opt-out & reply handling (grok/bug-fixing Phase 1) */}
        <div className="card bg-white dark:bg-slate-900 border border-slate-200 dark:border-slate-800 rounded-xl p-6 shadow-sm space-y-4">
          <h2 className="text-lg font-bold text-slate-900 dark:text-white m-0">Opt-out &amp; Replies</h2>
          <p className="text-sm text-slate-500 dark:text-slate-400">
            When a customer's whole message is one of these words (case, punctuation and emoji ignored), the lead is
            marked Do Not Message, its sequence stops and every queued message to it is cancelled.
          </p>
          <label className="block text-sm">
            <span className="font-semibold text-slate-700 dark:text-slate-300 block mb-1">Opt-out keywords (comma separated)</span>
            <input
              type="text"
              defaultValue={policy.optOutKeywords.join(", ")}
              key={`optOutKeywords-${policy.optOutKeywords.join(",")}`}
              onBlur={(e) => setPolicy({ ...policy, optOutKeywords: e.target.value.split(",").map((k) => k.trim()).filter(Boolean) })}
              className="input w-full"
            />
          </label>
          <label className="block text-sm">
            <span className="font-semibold text-slate-700 dark:text-slate-300 block mb-1">Re-subscribe keywords (comma separated)</span>
            <input
              type="text"
              defaultValue={policy.optInKeywords.join(", ")}
              key={`optInKeywords-${policy.optInKeywords.join(",")}`}
              onBlur={(e) => setPolicy({ ...policy, optInKeywords: e.target.value.split(",").map((k) => k.trim()).filter(Boolean) })}
              className="input w-full"
            />
            <span className="text-xs text-slate-500 dark:text-slate-400">
              Only undoes an opt-out the customer made with a keyword, never one set by your team.
            </span>
          </label>
          <label className="flex items-start gap-3 cursor-pointer text-sm">
            <input
              type="checkbox"
              checked={policy.stopSequenceOnReply}
              onChange={(e) => setPolicy({ ...policy, stopSequenceOnReply: e.target.checked })}
              className="w-4 h-4 rounded mt-0.5"
            />
            <span>
              <span className="font-bold block">Stop the sequence when the customer replies</span>
              <span className="text-xs text-slate-500 dark:text-slate-400">
                A human should answer a reply; the drip will not keep sending over the conversation.
              </span>
            </span>
          </label>
          <label className="flex items-start gap-3 cursor-pointer text-sm">
            <input
              type="checkbox"
              checked={Boolean(policy.automationRulesPaused)}
              onChange={(e) => setPolicy({ ...policy, automationRulesPaused: e.target.checked })}
              className="w-4 h-4 rounded mt-0.5"
            />
            <span>
              <span className="font-bold block">Pause all automation rules</span>
              <span className="text-xs text-slate-500 dark:text-slate-400">
                Rules on the Automations page stop starting sequences and moving stages. What happens while paused is not
                replayed later. Messages already queued still send.
              </span>
            </span>
          </label>
          <label className="block text-sm">
            <span className="font-semibold text-slate-700 dark:text-slate-300 block mb-1">Source for leads LeadDesk creates from WhatsApp</span>
            <select
              className="crm-ctl"
              value={policy.defaultInboundSource ?? ""}
              onChange={(e) => setPolicy({ ...policy, defaultInboundSource: e.target.value || null })}
            >
              <option value="">Not set</option>
              {sourceNames.map((n) => (
                <option key={n} value={n}>
                  {n}
                </option>
              ))}
            </select>
            <span className="text-xs text-slate-500 dark:text-slate-400">Edit the list under Lead Sources.</span>
          </label>
          <label className="block text-sm">
            <span className="font-semibold text-slate-700 dark:text-slate-300 block mb-1">Greeting for leads without a name</span>
            <input
              type="text"
              maxLength={40}
              value={policy.nameFallback ?? "there"}
              onChange={(e) => setPolicy({ ...policy, nameFallback: e.target.value })}
              className="input w-full"
              aria-label="Greeting for leads without a name"
            />
            <span className="text-xs text-slate-500 dark:text-slate-400">
              Used for {"{{display_name}}"} / {"{{first_name}}"} when a lead is still named after its phone number or is a
              hidden-number contact, e.g. &quot;Hi there&quot; instead of &quot;Hi +91 98…&quot;. When the name is followed by
              ji / sir / madam / bhai, that word is used alone: &quot;Namaste {"{{first_name}}"} ji&quot; becomes &quot;Namaste ji&quot;.
            </span>
          </label>
        </div>

        {/* Emergency Kill Switches Card */}
        <div className="card bg-white dark:bg-slate-900 border border-slate-200 dark:border-slate-800 rounded-xl p-6 shadow-sm space-y-4">
          <h2 className="text-lg font-bold text-slate-900 dark:text-white m-0">
            Emergency Kill Switches
          </h2>
          <p className="text-sm text-slate-500 dark:text-slate-400">
            Instant circuit breakers that halt operations immediately across all workers and extension senders.
          </p>

          <div className="space-y-3 pt-2">
            <div className="flex items-center gap-3 p-3.5 rounded-xl border border-rose-200 dark:border-rose-900/60 bg-rose-50/40 dark:bg-rose-950/20">
              <span
                className={`shrink-0 inline-flex items-center px-2 py-0.5 rounded-full text-[11px] font-bold uppercase tracking-wider border ${
                  policy.sendingKillSwitch
                    ? "bg-rose-600 text-white border-rose-600"
                    : "bg-white dark:bg-slate-800 text-slate-600 dark:text-slate-300 border-slate-300 dark:border-slate-700"
                }`}
              >
                {policy.sendingKillSwitch ? "Engaged" : "Off"}
              </span>
              <div>
                <span className="font-bold text-sm text-rose-600 dark:text-rose-400 block">
                  Global Sending Kill Switch
                </span>
                <span className="text-xs text-rose-500/80 dark:text-rose-400/70">
                  Blocks all outgoing message dispatches across manual, sequence, and AI flows.
                </span>
              </div>
            </div>

            <div className="flex items-center gap-3 p-3.5 rounded-xl border border-amber-200 dark:border-amber-900/60 bg-amber-50/40 dark:bg-amber-950/20">
              <span
                className={`shrink-0 inline-flex items-center px-2 py-0.5 rounded-full text-[11px] font-bold uppercase tracking-wider border ${
                  policy.aiKillSwitch
                    ? "bg-amber-600 text-white border-amber-600"
                    : "bg-white dark:bg-slate-800 text-slate-600 dark:text-slate-300 border-slate-300 dark:border-slate-700"
                }`}
              >
                {policy.aiKillSwitch ? "Engaged" : "Off"}
              </span>
              <div>
                <span className="font-bold text-sm text-amber-600 dark:text-amber-400 block">
                  AI Generation Kill Switch
                </span>
                <span className="text-xs text-amber-500/80 dark:text-amber-400/70">
                  Prevents AI reply generation, forcing fallback to the human operator.
                </span>
              </div>
            </div>

            <p className="text-xs text-slate-500 dark:text-slate-400">
              Read-only. These switches are set via the{" "}
              <code className="font-mono">LEAD_DESK_SENDING_ENABLED</code> /{" "}
              <code className="font-mono">LEAD_DESK_AI_ENABLED</code> environment variables on the server
              (set to <code className="font-mono">false</code> to engage) and take effect after a restart.
            </p>
          </div>
        </div>

        <div className="flex justify-end pt-2">
          <button
            type="submit"
            disabled={saving}
            className="btn btn-primary text-sm px-6 py-2.5 font-bold rounded-lg"
          >
            {saving ? "Saving Policy..." : "Save Desk Policy"}
          </button>
        </div>
      </form>

      {/* Operator Security Card */}
      <div className="card bg-white dark:bg-slate-900 border border-slate-200 dark:border-slate-800 rounded-xl p-6 shadow-sm space-y-4">
        <h2 className="text-lg font-bold text-slate-900 dark:text-white m-0">
          Operator Account Security
        </h2>
        <p className="text-sm text-slate-500 dark:text-slate-400">
          Update the master operator password. All other active sessions and cookies will be revoked immediately.
        </p>

        {pwdMsg && (
          <div className="p-3.5 rounded-lg bg-emerald-50 dark:bg-emerald-950/40 border border-emerald-200 dark:border-emerald-900 text-emerald-800 dark:text-emerald-300 text-sm">
            {pwdMsg}
          </div>
        )}

        {pwdErr && (
          <div className="p-3.5 rounded-lg bg-rose-50 dark:bg-rose-950/40 border border-rose-200 dark:border-rose-900 text-rose-700 dark:text-rose-300 text-sm">
            {pwdErr}
          </div>
        )}

        <form onSubmit={handleChangePassword} className="space-y-4 max-w-md">
          <div>
            <label className="text-xs font-bold text-slate-500 dark:text-slate-400 block mb-1.5 uppercase tracking-wider">
              Current Password
            </label>
            <input
              type="password"
              required
              value={currentPassword}
              onChange={(e) => setCurrentPassword(e.target.value)}
              className="w-full px-3.5 py-2.5 rounded-lg border border-slate-300 dark:border-slate-700 bg-white dark:bg-slate-800 text-slate-900 dark:text-white text-sm focus:outline-none focus:ring-2 focus:ring-indigo-500 transition-colors"
            />
          </div>

          <div>
            <label className="text-xs font-bold text-slate-500 dark:text-slate-400 block mb-1.5 uppercase tracking-wider">
              New Password (minimum 12 characters)
            </label>
            <input
              type="password"
              required
              minLength={12}
              value={nextPassword}
              onChange={(e) => setNextPassword(e.target.value)}
              className="w-full px-3.5 py-2.5 rounded-lg border border-slate-300 dark:border-slate-700 bg-white dark:bg-slate-800 text-slate-900 dark:text-white text-sm focus:outline-none focus:ring-2 focus:ring-indigo-500 transition-colors"
            />
          </div>

          <button
            type="submit"
            disabled={pwdSubmitting}
            className="btn btn-secondary text-sm px-5 py-2.5 font-medium rounded-lg"
          >
            {pwdSubmitting ? "Updating..." : "Update Password"}
          </button>
        </form>
      </div>
    </div>
  );
}
