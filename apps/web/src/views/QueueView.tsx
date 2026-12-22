import { useCallback, useEffect, useState } from "react";
import { ClampText } from "../components/ClampText.js";
import { apiRequest } from "../api.js";
import { useRouter } from "../router.js";
import { useToasts, ToastStack } from "../components/Toast.js";
import { ConfirmModal } from "../components/BillingParts.js";

interface OutboundItem {
  id: string;
  leadId: string;
  toE164: string;
  toJid: string | null;
  body: string;
  kind: string;
  status: string;
  dueAt: string;
  attemptCount: number;
  lastError: string | null;
  waMessageId: string | null;
  createdAt: string;
  sentAt: string | null;
  /** an image sent with the text (sequence steps) */
  mediaId?: string | null;
}

const TABS = [
  { id: "queued", label: "Queued" },
  { id: "needs_approval", label: "Needs Approval" },
  { id: "needs_review", label: "Needs Review" },
  { id: "failed", label: "Failed" },
  { id: "sent", label: "Sent" },
  { id: "expired", label: "Expired" },
] as const;

type TabId = (typeof TABS)[number]["id"];
type BulkStatus = "needs_approval" | "needs_review" | "failed";
type Counts = Partial<Record<TabId, number>>;

const KIND_LABEL: Record<string, string> = { manual: "Manual", scheduled: "Scheduled", sequence: "Sequence", ai_reply: "AI reply" };

/** What the "do all" button says and does on each tab that has one. */
const BULK: Record<BulkStatus, { button: string; title: string; banner: (n: number) => string; confirm: string; done: string }> = {
  needs_approval: {
    button: "Approve & send all",
    title: "Approve and send every waiting message?",
    banner: (n) => `${n} message${n === 1 ? " is" : "s are"} waiting for your approval.`,
    confirm:
      "Every message in Needs Approval moves to the queue now, as it is. They still go out one by one under your sending limits and spacing. Leads marked do-not-message are skipped.",
    done: "approved and queued",
  },
  needs_review: {
    button: "Resend all",
    title: "Resend every message in Needs Review?",
    banner: (n) =>
      `${n} message${n === 1 ? "" : "s"} could not be confirmed as delivered. Check WhatsApp first — some may already have reached the lead.`,
    confirm:
      "These sends were interrupted, so WhatsApp may already have delivered some of them. Resending puts all of them back in the queue and can send a message twice. Leads marked do-not-message are skipped.",
    done: "queued to send again",
  },
  failed: {
    button: "Retry all",
    title: "Retry every failed message?",
    banner: (n) => `${n} message${n === 1 ? "" : "s"} failed to send.`,
    confirm: "Every failed message goes back to the queue and is tried again, one by one under your sending limits. Leads marked do-not-message are skipped.",
    done: "queued to retry",
  },
};

function shortDate(iso: string): string {
  const d = new Date(iso);
  if (Number.isNaN(d.getTime())) return "—";
  const sameYear = d.getFullYear() === new Date().getFullYear();
  return d.toLocaleString(undefined, {
    day: "numeric",
    month: "short",
    ...(sameYear ? {} : { year: "numeric" }),
    hour: "numeric",
    minute: "2-digit",
  });
}

export function QueueView() {
  const { navigate } = useRouter();
  const { toasts, push, dismiss } = useToasts();
  const [activeTab, setActiveTab] = useState<TabId>("queued");
  const [items, setItems] = useState<OutboundItem[]>([]);
  const [counts, setCounts] = useState<Counts>({});
  const [loading, setLoading] = useState(true);
  const [actionError, setActionError] = useState<string | null>(null);
  const [nextCursor, setNextCursor] = useState<string | null>(null);
  const [loadingMore, setLoadingMore] = useState(false);
  const [busyId, setBusyId] = useState<string | null>(null);
  const [bulkConfirm, setBulkConfirm] = useState<BulkStatus | null>(null);
  const [bulkBusy, setBulkBusy] = useState(false);

  // Edit / Approve modal state
  const [editingItem, setEditingItem] = useState<OutboundItem | null>(null);
  const [editBody, setEditBody] = useState("");
  const [modalError, setModalError] = useState<string | null>(null);
  const [modalSubmitting, setModalSubmitting] = useState(false);

  const loadCounts = useCallback(async () => {
    try {
      const res = await apiRequest<{ counts: Counts }>("/api/v1/outbound/counts");
      setCounts(res.counts);
    } catch {
      // the badges are a convenience; the list still works without them
    }
  }, []);

  const loadItems = useCallback(
    async (status: TabId) => {
      setLoading(true);
      setActionError(null);
      void loadCounts();
      try {
        const res = await apiRequest<{ items: OutboundItem[]; nextCursor?: string | null }>(
          `/api/v1/outbound?status=${encodeURIComponent(status)}`
        );
        setItems(res.items);
        setNextCursor(res.nextCursor ?? null);
      } catch (err: any) {
        setActionError(err.message || "Failed to load queue items.");
      } finally {
        setLoading(false);
      }
    },
    [loadCounts]
  );

  useEffect(() => {
    void loadItems(activeTab);
  }, [activeTab, loadItems]);

  const loadMore = async () => {
    if (!nextCursor) return;
    setLoadingMore(true);
    setActionError(null);
    try {
      const res = await apiRequest<{ items: OutboundItem[]; nextCursor?: string | null }>(
        `/api/v1/outbound?status=${encodeURIComponent(activeTab)}&cursor=${encodeURIComponent(nextCursor)}`
      );
      setItems((prev) => [...prev, ...res.items.filter((r) => !prev.some((p) => p.id === r.id))]);
      setNextCursor(res.nextCursor ?? null);
    } catch (err: any) {
      setActionError(err.message || "Failed to load more queue items.");
    } finally {
      setLoadingMore(false);
    }
  };

  const rowAction = async (id: string, run: () => Promise<unknown>, fallback: string) => {
    setActionError(null);
    setBusyId(id);
    try {
      await run();
      await loadItems(activeTab);
    } catch (err: any) {
      setActionError(err.message || fallback);
    } finally {
      setBusyId(null);
    }
  };

  const handleApprove = async (id: string, customBody?: string) => {
    if (customBody === undefined) {
      return rowAction(
        id,
        () => apiRequest(`/api/v1/outbound/${id}/approve`, { method: "POST", body: JSON.stringify({}) }),
        "Failed to approve message."
      );
    }
    // Errors from the Edit & Approve modal are shown inside the modal so they aren't hidden behind the overlay.
    setModalError(null);
    setModalSubmitting(true);
    try {
      await apiRequest(`/api/v1/outbound/${id}/approve`, { method: "POST", body: JSON.stringify({ body: customBody }) });
      setEditingItem(null);
      void loadItems(activeTab);
    } catch (err: any) {
      setModalError(err.message || "Failed to approve message.");
    } finally {
      setModalSubmitting(false);
    }
  };

  const handleDiscard = (id: string) => {
    if (!window.confirm("Discard this draft? It will not be sent.")) return;
    void rowAction(id, () => apiRequest(`/api/v1/outbound/${id}/discard`, { method: "POST" }), "Failed to discard message.");
  };

  const handleCancel = (id: string) => {
    if (!window.confirm("Cancel this message? It will not be sent.")) return;
    void rowAction(id, () => apiRequest(`/api/v1/outbound/${id}/cancel`, { method: "POST" }), "Failed to cancel message.");
  };

  const handleRetry = (id: string) =>
    void rowAction(id, () => apiRequest(`/api/v1/outbound/${id}/retry`, { method: "POST" }), "Failed to retry message.");

  const runBulk = async (status: BulkStatus) => {
    setBulkBusy(true);
    setActionError(null);
    try {
      const res = await apiRequest<{ requeued: number; skipped: number }>("/api/v1/outbound/resend-all", {
        method: "POST",
        body: JSON.stringify({ status }),
      });
      push(
        "success",
        `${res.requeued} message${res.requeued === 1 ? "" : "s"} ${BULK[status].done}.${
          res.skipped ? ` ${res.skipped} skipped (lead marked do-not-message or archived).` : ""
        }`
      );
      setBulkConfirm(null);
      await loadItems(activeTab);
    } catch (err: any) {
      setBulkConfirm(null);
      setActionError(err.message || "Could not resend the messages.");
    } finally {
      setBulkBusy(false);
    }
  };

  const bulkStatus = (activeTab === "needs_approval" || activeTab === "needs_review" || activeTab === "failed" ? activeTab : null) as BulkStatus | null;
  const bulkCount = bulkStatus ? counts[bulkStatus] ?? items.length : 0;
  const showError = activeTab === "failed" || activeTab === "needs_review";

  return (
    <div className="view-container page-fill animate-fade-in space-y-6">
      <ToastStack toasts={toasts} onDismiss={dismiss} />
      {/* View Header */}
      <div className="view-header flex flex-col md:flex-row md:items-start justify-between gap-4">
        <div className="min-w-0">
          <h1 className="text-3xl font-extrabold tracking-tight text-slate-900 dark:text-white m-0">Outbound Queue</h1>
          <p className="text-base text-slate-500 dark:text-slate-400 mt-1 mb-0">
            Every WhatsApp message waiting to go out, waiting for you, or already sent. Messages leave one by one within your
            sending limits.
          </p>
        </div>
        <button type="button" className="btn btn-secondary btn-sm shrink-0 whitespace-nowrap" onClick={() => void loadItems(activeTab)}>
          Refresh
        </button>
      </div>

      {/* Tabs Filter Bar */}
      <div className="flex max-w-full flex-wrap gap-1.5 p-1.5 bg-slate-100 dark:bg-slate-800 rounded-xl border border-slate-200 dark:border-slate-700 w-fit" role="tablist">
        {TABS.map((tab) => {
          const n = counts[tab.id];
          const urgent = (tab.id === "needs_approval" || tab.id === "needs_review" || tab.id === "failed") && (n ?? 0) > 0;
          return (
            <button
              key={tab.id}
              type="button"
              role="tab"
              aria-selected={activeTab === tab.id}
              className={`inline-flex items-center gap-2 px-3.5 py-2 rounded-lg text-sm font-semibold transition-all duration-150 ${
                activeTab === tab.id
                  ? "bg-white dark:bg-slate-900 text-slate-900 dark:text-white shadow-sm"
                  : "text-slate-500 dark:text-slate-400 hover:text-slate-900 dark:hover:text-white hover:bg-white/60 dark:hover:bg-slate-900/40"
              }`}
              onClick={() => setActiveTab(tab.id)}
            >
              {tab.label}
              {n !== undefined && n > 0 && (
                <span
                  className={`min-w-[1.25rem] rounded-full px-1.5 py-0.5 text-center text-[11px] font-bold leading-none tabular-nums ${
                    urgent ? "bg-rose-500 text-white" : "bg-slate-200 text-slate-700 dark:bg-slate-700 dark:text-slate-200"
                  }`}
                >
                  {n > 999 ? "999+" : n}
                </span>
              )}
            </button>
          );
        })}
      </div>

      {bulkStatus && bulkCount > 0 && !loading && (
        <div
          className={`flex flex-col gap-3 rounded-xl border p-4 text-sm sm:flex-row sm:items-center sm:justify-between ${
            bulkStatus === "needs_approval"
              ? "border-indigo-200 bg-indigo-50 text-indigo-900 dark:border-indigo-900 dark:bg-indigo-950/40 dark:text-indigo-200"
              : "border-amber-200 bg-amber-50 text-amber-900 dark:border-amber-900 dark:bg-amber-950/40 dark:text-amber-200"
          }`}
        >
          <span>{BULK[bulkStatus].banner(bulkCount)}</span>
          <button
            type="button"
            className="btn btn-primary btn-sm shrink-0 whitespace-nowrap"
            disabled={bulkBusy}
            onClick={() => setBulkConfirm(bulkStatus)}
          >
            {BULK[bulkStatus].button} ({bulkCount})
          </button>
        </div>
      )}

      {actionError && (
        <div className="p-4 rounded-xl bg-rose-50 dark:bg-rose-950/40 border border-rose-200 dark:border-rose-900 text-rose-700 dark:text-rose-300 text-sm" role="alert">
          {actionError}
        </div>
      )}

      {/* Queue Items Table */}
      <div className="page-scroll crm-scroll card bg-white dark:bg-slate-900 border border-slate-200 dark:border-slate-800 rounded-xl !p-0 shadow-sm overflow-hidden">
        {loading ? (
          <div className="py-16 text-center text-slate-400 dark:text-slate-500">
            <div className="inline-block w-6 h-6 border-2 border-indigo-600 border-t-transparent rounded-full animate-spin mb-2" />
            <p className="text-sm">Loading queue items...</p>
          </div>
        ) : items.length === 0 ? (
          <div className="py-16 text-center text-slate-400 dark:text-slate-500">
            Nothing in <strong className="text-slate-700 dark:text-slate-300">{TABS.find((t) => t.id === activeTab)?.label}</strong> right now.
          </div>
        ) : (
          <div className="overflow-x-auto lg:overflow-visible">
            <table className="sticky-head w-full text-left text-sm divide-y divide-slate-200 dark:divide-slate-800">
              <thead className="bg-slate-50 dark:bg-slate-800/60 text-xs uppercase font-semibold text-slate-500 dark:text-slate-400">
                <tr>
                  <th className="whitespace-nowrap px-4 py-3.5">Recipient</th>
                  <th className="whitespace-nowrap px-3 py-3.5">Type</th>
                  <th className="px-4 py-3.5">Message</th>
                  <th className="whitespace-nowrap px-3 py-3.5">{activeTab === "sent" ? "Sent" : "Due"}</th>
                  <th className="whitespace-nowrap px-3 py-3.5 text-center" title="Send attempts">
                    Tries
                  </th>
                  {showError ? <th className="whitespace-nowrap px-3 py-3.5">Last error</th> : null}
                  <th className="whitespace-nowrap px-4 py-3.5 text-right">Actions</th>
                </tr>
              </thead>
              <tbody className="divide-y divide-slate-100 dark:divide-slate-800/60">
                {items.map((row) => {
                  const busy = busyId === row.id;
                  return (
                    <tr key={row.id} className="align-top hover:bg-slate-50/70 dark:hover:bg-slate-800/40 transition-colors">
                      <td className="px-4 py-3.5 whitespace-nowrap">
                        <button
                          type="button"
                          className="font-bold text-sm text-slate-900 hover:text-indigo-600 dark:text-white dark:hover:text-indigo-400"
                          onClick={() => navigate(`/leads/${encodeURIComponent(row.leadId)}`)}
                          title="Open lead"
                        >
                          {row.toE164 || "Unknown number"}
                        </button>
                        {row.toJid && (
                          <div className="max-w-[11rem] truncate text-xs text-slate-400 font-mono" title={row.toJid}>
                            {row.toJid}
                          </div>
                        )}
                      </td>
                      <td className="px-3 py-3.5 whitespace-nowrap">
                        <span className="inline-flex items-center px-2.5 py-0.5 rounded-full text-xs font-semibold bg-slate-100 text-slate-700 dark:bg-slate-800 dark:text-slate-300">
                          {KIND_LABEL[row.kind] ?? row.kind}
                        </span>
                      </td>
                      <td className="px-4 py-3.5 text-sm text-slate-800 dark:text-slate-200 min-w-[14rem] leading-relaxed">
                        {row.mediaId && (
                          <a
                            href={`/api/v1/media/${encodeURIComponent(row.mediaId)}`}
                            target="_blank"
                            rel="noreferrer"
                            className="mb-2 flex w-fit items-center gap-2 rounded-lg border border-slate-200 bg-slate-50 p-1 pr-2.5 text-xs font-semibold text-slate-600 no-underline hover:border-indigo-300 dark:border-slate-700 dark:bg-slate-800 dark:text-slate-300"
                            title="Open the image"
                          >
                            <img
                              src={`/api/v1/media/${encodeURIComponent(row.mediaId)}`}
                              alt=""
                              loading="lazy"
                              className="h-9 w-9 rounded-md object-cover"
                            />
                            📎 Image attached
                          </a>
                        )}
                        <ClampText text={row.body} />
                      </td>
                      <td className="px-3 py-3.5 text-xs text-slate-500 dark:text-slate-400 whitespace-nowrap" title={new Date(activeTab === "sent" && row.sentAt ? row.sentAt : row.dueAt).toLocaleString()}>
                        {shortDate(activeTab === "sent" && row.sentAt ? row.sentAt : row.dueAt)}
                      </td>
                      <td className="px-3 py-3.5 text-center text-xs font-mono text-slate-600 dark:text-slate-300">{row.attemptCount}</td>
                      {showError && (
                        <td className="max-w-[12rem] px-3 py-3.5 text-xs text-rose-600 dark:text-rose-400 font-medium">
                          <span className="line-clamp-3 wrap-anywhere" title={row.lastError || undefined}>
                            {row.lastError || "—"}
                          </span>
                        </td>
                      )}
                      <td className="px-4 py-3.5">
                        <div className="ml-auto flex w-[8.5rem] flex-col items-stretch gap-1.5">
                          {row.status === "needs_approval" && (
                            <>
                              <button type="button" className="btn btn-primary btn-xs" disabled={busy} onClick={() => void handleApprove(row.id)}>
                                {busy ? "Working…" : "Approve"}
                              </button>
                              <button
                                type="button"
                                className="btn btn-secondary btn-xs"
                                disabled={busy}
                                onClick={() => {
                                  setEditingItem(row);
                                  setEditBody(row.body);
                                  setModalError(null);
                                }}
                              >
                                Edit &amp; approve
                              </button>
                              <button type="button" className="btn btn-danger btn-xs" disabled={busy} onClick={() => handleDiscard(row.id)}>
                                Discard
                              </button>
                            </>
                          )}
                          {row.status === "queued" && (
                            <button type="button" className="btn btn-danger btn-xs" disabled={busy} onClick={() => handleCancel(row.id)}>
                              Cancel
                            </button>
                          )}
                          {(row.status === "failed" || row.status === "needs_review") && (
                            <button type="button" className="btn btn-secondary btn-xs" disabled={busy} onClick={() => handleRetry(row.id)}>
                              {busy ? "Working…" : row.status === "needs_review" ? "Resend" : "Retry"}
                            </button>
                          )}
                          {activeTab === "sent" && row.waMessageId && (
                            <span className="truncate text-right font-mono text-[11px] text-slate-400" title={`WhatsApp message ID: ${row.waMessageId}`}>
                              {row.waMessageId}
                            </span>
                          )}
                        </div>
                      </td>
                    </tr>
                  );
                })}
              </tbody>
            </table>
            {nextCursor && (
              <div className="flex justify-center py-4 border-t border-slate-100 dark:border-slate-800">
                <button type="button" className="btn btn-secondary btn-sm" onClick={loadMore} disabled={loadingMore}>
                  {loadingMore ? "Loading..." : "Load more"}
                </button>
              </div>
            )}
          </div>
        )}
      </div>

      {bulkConfirm && (
        <ConfirmModal
          title={BULK[bulkConfirm].title}
          confirmLabel={`${BULK[bulkConfirm].button} (${bulkCount})`}
          danger={bulkConfirm === "needs_review"}
          busy={bulkBusy}
          message={<p className="m-0">{BULK[bulkConfirm].confirm}</p>}
          onCancel={() => setBulkConfirm(null)}
          onConfirm={() => void runBulk(bulkConfirm)}
        />
      )}

      {/* Edit & Approve Modal */}
      {editingItem && (
        <div className="modal-backdrop" role="dialog" aria-modal="true" aria-label="Edit and approve message">
          <div className="modal-content max-w-lg space-y-4">
            <div className="flex items-center justify-between gap-3 pb-2 border-b border-slate-100 dark:border-slate-800">
              <h3 className="text-xl font-bold text-slate-900 dark:text-white m-0">Edit &amp; approve</h3>
              <span className="text-xs font-mono text-slate-400">{editingItem.toE164}</span>
            </div>

            <div>
              <label htmlFor="queue-edit-body" className="text-sm font-semibold text-slate-700 dark:text-slate-300 block mb-1.5">
                Message
              </label>
              <textarea
                id="queue-edit-body"
                rows={6}
                value={editBody}
                onChange={(e) => setEditBody(e.target.value)}
                className="w-full px-3.5 py-2.5 rounded-lg border border-slate-300 dark:border-slate-700 bg-white dark:bg-slate-800 text-slate-900 dark:text-white placeholder-slate-400 focus:outline-none focus:ring-2 focus:ring-indigo-500 focus:border-indigo-500 text-sm transition-colors"
              />
              <div className="flex justify-between items-center text-xs text-slate-400 mt-1">
                <span>{editingItem.mediaId ? "The attached image is sent with this text." : "Sent as soon as the queue reaches it."}</span>
                <span>{editBody.length} characters</span>
              </div>
            </div>

            {modalError && (
              <div className="p-3 rounded-lg bg-rose-50 dark:bg-rose-950/40 border border-rose-200 dark:border-rose-900 text-rose-700 dark:text-rose-300 text-sm" role="alert">
                {modalError}
              </div>
            )}

            <div className="flex items-center justify-end gap-3 pt-2">
              <button
                type="button"
                className="btn btn-secondary btn-sm"
                onClick={() => {
                  setEditingItem(null);
                  setModalError(null);
                }}
              >
                Cancel
              </button>
              <button
                type="button"
                className="btn btn-primary btn-sm"
                onClick={() => void handleApprove(editingItem.id, editBody)}
                disabled={modalSubmitting || !editBody.trim()}
              >
                {modalSubmitting ? "Approving..." : "Approve & send"}
              </button>
            </div>
          </div>
        </div>
      )}
    </div>
  );
}
