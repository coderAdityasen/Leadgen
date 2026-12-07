/**
 * "Export CSV" on the Leads page (2026-12-07 complaint). Downloads every lead matching the
 * current search + filters (+ the open stage on the stage board) from GET /api/v1/leads/export,
 * not just the cards that are loaded.
 */

export interface ExportResult {
  rows: number;
  withoutPhone: number;
  truncated: boolean;
}

/** /api/v1/leads/export?<board filters>[&stageId=…] */
export function exportUrl(filterParams: URLSearchParams, stageId: string | null): string {
  const p = new URLSearchParams(filterParams);
  if (stageId) p.set("stageId", stageId);
  const qs = p.toString();
  return `/api/v1/leads/export${qs ? `?${qs}` : ""}`;
}

export function readExportHeaders(h: Pick<Headers, "get">): ExportResult {
  return {
    rows: Number(h.get("x-leaddesk-export-rows") ?? 0) || 0,
    withoutPhone: Number(h.get("x-leaddesk-export-without-phone") ?? 0) || 0,
    truncated: h.get("x-leaddesk-export-truncated") === "true",
  };
}

/** Toast text after a download. */
export function exportSummary(r: ExportResult): string {
  if (r.rows === 0) return "No leads match these filters — nothing to export.";
  const parts = [`${r.rows.toLocaleString("en-IN")} lead${r.rows === 1 ? "" : "s"} exported.`];
  if (r.withoutPhone) parts.push(`${r.withoutPhone} hidden-number contact${r.withoutPhone === 1 ? " has" : "s have"} no phone in the file.`);
  if (r.truncated) parts.push("Export stops at the newest 50,000 — narrow the filters for the rest.");
  return parts.join(" ");
}

export function fileNameFrom(disposition: string | null): string {
  const m = disposition?.match(/filename="([^"]+)"/);
  return m?.[1] ?? "leads.csv";
}

/** Fetch the CSV and hand it to the browser as a file download. */
export async function downloadLeadsCsv(url: string): Promise<ExportResult> {
  const res = await fetch(url, { credentials: "same-origin" });
  if (res.status === 401) {
    window.location.href = "/login";
    throw { code: "http_401", message: "Please log in again." };
  }
  if (!res.ok) {
    let message = res.statusText || "Export failed";
    try {
      message = ((await res.json()) as { error?: { message?: string } }).error?.message ?? message;
    } catch {
      /* not JSON */
    }
    throw { code: `http_${res.status}`, message };
  }
  const result = readExportHeaders(res.headers);
  const blob = await res.blob();
  const href = URL.createObjectURL(blob);
  const a = document.createElement("a");
  a.href = href;
  a.download = fileNameFrom(res.headers.get("content-disposition"));
  document.body.appendChild(a);
  a.click();
  a.remove();
  setTimeout(() => URL.revokeObjectURL(href), 1000);
  return result;
}
