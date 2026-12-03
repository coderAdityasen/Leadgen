/** Minimal RFC 4180 CSV parser (quotes, escaped quotes, CRLF, BOM). Returns rows of cells. */
export function parseCsv(text: string): string[][] {
  const rows: string[][] = [];
  let row: string[] = [];
  let cell = "";
  let inQuotes = false;
  const src = text.charCodeAt(0) === 0xfeff ? text.slice(1) : text;
  for (let i = 0; i < src.length; i++) {
    const ch = src[i]!;
    if (inQuotes) {
      if (ch === '"') {
        if (src[i + 1] === '"') {
          cell += '"';
          i++;
        } else {
          inQuotes = false;
        }
      } else {
        cell += ch;
      }
      continue;
    }
    if (ch === '"' && cell === "") {
      inQuotes = true;
    } else if (ch === ",") {
      row.push(cell);
      cell = "";
    } else if (ch === "\n" || ch === "\r") {
      if (ch === "\r" && src[i + 1] === "\n") i++;
      row.push(cell);
      rows.push(row);
      row = [];
      cell = "";
    } else {
      cell += ch;
    }
  }
  if (cell !== "" || row.length > 0) {
    row.push(cell);
    rows.push(row);
  }
  return rows.filter((r) => r.some((c) => c.trim() !== ""));
}

const HEADER_ALIASES: Record<string, string> = {
  name: "name", "full name": "name", "display name": "name", displayname: "name", "lead name": "name", "customer name": "name",
  phone: "phone", mobile: "phone", "mobile number": "phone", "phone number": "phone", whatsapp: "phone", "whatsapp number": "phone", number: "phone", contact: "phone",
  email: "email", "e-mail": "email", "email address": "email",
  company: "company", organisation: "company", organization: "company", business: "company",
  notes: "notes", note: "notes", remarks: "notes", comment: "notes", comments: "notes",
  stage: "stage", status: "stage",
  source: "source", "lead source": "source",
  campaign: "campaign",
  tags: "tags", tag: "tags", labels: "tags",
};

export interface ImportRow {
  name?: string;
  phone?: string;
  email?: string;
  company?: string;
  notes?: string;
  stage?: string;
  source?: string;
  campaign?: string;
  tags?: string;
}

/** CSV text with a header row -> objects keyed by our column names. Unknown columns are ignored. */
export function csvToImportRows(text: string): { rows: ImportRow[]; columns: string[]; unknownColumns: string[] } {
  const table = parseCsv(text);
  if (table.length === 0) return { rows: [], columns: [], unknownColumns: [] };
  const header = table[0]!.map((h) => h.trim().toLowerCase().replace(/[_]+/g, " "));
  const mapped = header.map((h) => HEADER_ALIASES[h] ?? null);
  const rows = table.slice(1).map((cells) => {
    const r: Record<string, string> = {};
    mapped.forEach((key, i) => {
      if (key && cells[i] !== undefined && r[key] === undefined) r[key] = cells[i]!.trim();
    });
    return r as ImportRow;
  });
  return {
    rows,
    columns: mapped.filter((m): m is string => Boolean(m)),
    unknownColumns: header.filter((_, i) => !mapped[i]),
  };
}
