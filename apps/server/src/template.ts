/**
 * Message personalisation for sequences, manual sends, scheduled messages and quick replies.
 *
 * Tokens: {{display_name}} (the lead's name) and {{first_name}} (its first word).
 * A lead nobody has named yet (name_is_placeholder = 1, or a name that is just a phone number /
 * the "WhatsApp contact (hidden number …)" label) gets the desk's fallback word instead
 * (desk_policy.name_fallback, default "there"), so customers never receive
 * "Hi +919876543210" or "Hi WhatsApp contact (hidden number …1234)".
 */

export const TEMPLATE_TOKENS = ["{{display_name}}", "{{first_name}}"] as const;
export const DEFAULT_NAME_FALLBACK = "there";
const MAX_FALLBACK_CHARS = 40;

/** First `{{…}}` token that is not supported, or null when the template is fine. */
export function invalidTemplateToken(body: string): string | null {
  const matches = body.match(/\{\{[^}]*\}\}|\{\{/g);
  if (!matches) return null;
  for (const m of matches) if (!(TEMPLATE_TOKENS as readonly string[]).includes(m)) return m;
  return null;
}

export function hasTemplateToken(body: string): boolean {
  return /\{\{(display_name|first_name)\}\}/.test(body);
}

/** True when the stored name is not a real person/business name. */
export function looksLikePlaceholderName(name: string | null | undefined): boolean {
  const n = (name ?? "").trim();
  if (!n) return true;
  if (/^WhatsApp contact( \(hidden number …?\d*\))?$/i.test(n)) return true;
  if (/@(c\.us|s\.whatsapp\.net|lid|g\.us)$/i.test(n)) return true;
  // Only digits, spaces, +, -, (, ) and at least 6 digits: a phone number.
  if (/^[+\d\s().-]+$/.test(n) && n.replace(/\D/g, "").length >= 6) return true;
  return false;
}

/** Clean, validated fallback word; null when invalid. */
export function normalizeNameFallback(value: unknown): string | null {
  if (typeof value !== "string") return null;
  const v = value.replace(/\s+/g, " ").trim();
  if (!v || v.length > MAX_FALLBACK_CHARS || v.includes("{{")) return null;
  return v;
}

export interface NameSource {
  display_name?: string | null;
  name_is_placeholder?: number | boolean | null;
}

/** The name to greet the lead with ({{display_name}}). */
export function greetingName(lead: NameSource | null | undefined, fallback?: string | null): string {
  const fb = normalizeNameFallback(fallback) ?? DEFAULT_NAME_FALLBACK;
  if (!lead || lead.name_is_placeholder === 1 || lead.name_is_placeholder === true) return fb;
  // Strip WhatsApp decoration such as a leading "~" from push names.
  const name = (lead.display_name ?? "").replace(/^~\s*/, "").trim();
  return looksLikePlaceholderName(name) ? fb : name;
}

/** First word of the greeting name ({{first_name}}), e.g. "Priya" for "Priya Sharma". */
export function firstName(lead: NameSource | null | undefined, fallback?: string | null): string {
  const full = greetingName(lead, fallback);
  const fb = normalizeNameFallback(fallback) ?? DEFAULT_NAME_FALLBACK;
  if (full === fb) return fb;
  const word = full.split(/\s+/)[0] ?? "";
  // Titles alone ("Dr.", "Mr") are not a first name; keep the next word with them.
  if (/^(dr|mr|mrs|ms|shri|smt)\.?$/i.test(word)) return full.split(/\s+/).slice(0, 2).join(" ");
  return word || fb;
}

/**
 * Fill the tokens. A replacer function is used so `$&`, `$'` etc. in a lead's name are inserted
 * literally instead of being treated as replacement patterns.
 */
export function renderTemplate(template: string, lead: NameSource | null | undefined, fallback?: string | null): string {
  if (!hasTemplateToken(template)) return template;
  const display = greetingName(lead, fallback);
  const first = firstName(lead, fallback);
  let out = template;
  if (display === (normalizeNameFallback(fallback) ?? DEFAULT_NAME_FALLBACK)) {
    // No real name (bug N13): "Namaste {{first_name}} ji" must not become "Namaste there ji".
    // When an honorific follows the token, the honorific alone is the greeting: "Namaste ji",
    // and at the start of a line "Ji, ek update…".
    out = out.replace(HONORIFIC_AFTER_TOKEN, (_m, _tok, word: string, offset: number, whole: string) => {
      const atLineStart = offset === 0 || /\n[ \t]*$/.test(whole.slice(0, offset));
      return atLineStart ? word.charAt(0).toUpperCase() + word.slice(1) : word;
    });
  }
  return out
    .replace(/\{\{display_name\}\}/g, () => display)
    .replace(/\{\{first_name\}\}/g, () => first);
}

/** `{{token}}` followed by a respectful word that already works as a greeting on its own. */
const HONORIFIC_AFTER_TOKEN =
  /\{\{(display_name|first_name)\}\}[ \t]+(ji|jee|sir|madam|ma'am|mam|sahab|saheb|sahib|bhai|bhaiya|didi|bhabhi)(?![\p{L}\p{N}])/giu;

/**
 * Square-bracket fill-ins left in a message, e.g. "[price list]" or "[dealer_name]" (bug N14):
 * almost always template text the desk meant to replace before it goes to customers.
 */
export function unfilledPlaceholders(body: string): string[] {
  const found = body.match(/\[[^\[\]\n]{1,40}\]/g) ?? [];
  return [...new Set(found)];
}
