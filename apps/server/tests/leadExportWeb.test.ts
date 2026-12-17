import { describe, it, expect } from "vitest";
import { exportSummary, exportUrl, fileNameFrom, readExportHeaders } from "../../web/src/leadExport.js";

// Web side of the 2026-12-07 export: URL built from the board's filters, toast text.
describe("web lead export helpers", () => {
  it("builds the export URL from the board filters and the open stage", () => {
    expect(exportUrl(new URLSearchParams(), null)).toBe("/api/v1/leads/export");
    const p = new URLSearchParams({ q: "bopal", source: "Meta ads", tag: "vip" });
    expect(exportUrl(p, "stg_1")).toBe("/api/v1/leads/export?q=bopal&source=Meta+ads&tag=vip&stageId=stg_1");
    expect(p.has("stageId")).toBe(false); // caller's params untouched
  });

  it("reads the summary headers and writes the toast", () => {
    const h = new Headers({ "x-leaddesk-export-rows": "1240", "x-leaddesk-export-without-phone": "3", "x-leaddesk-export-truncated": "false" });
    const r = readExportHeaders(h);
    expect(r).toEqual({ rows: 1240, withoutPhone: 3, truncated: false });
    expect(exportSummary(r)).toBe("1,240 leads exported. 3 hidden-number contacts have no phone in the file.");
    expect(exportSummary({ rows: 1, withoutPhone: 0, truncated: false })).toBe("1 lead exported.");
    expect(exportSummary({ rows: 0, withoutPhone: 0, truncated: false })).toMatch(/nothing to export/);
    expect(exportSummary({ rows: 50000, withoutPhone: 0, truncated: true })).toMatch(/newest 50,000/);
    expect(readExportHeaders(new Headers())).toEqual({ rows: 0, withoutPhone: 0, truncated: false });
  });

  it("takes the file name from Content-Disposition", () => {
    expect(fileNameFrom('attachment; filename="leads-2026-12-07.csv"')).toBe("leads-2026-12-07.csv");
    expect(fileNameFrom(null)).toBe("leads.csv");
  });
});
