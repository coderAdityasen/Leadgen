import { useId } from "react";

/** Product and agency names, in one place. */
export const PRODUCT_NAME = "Lead Desk";
export const AGENCY_NAME = "Adsngrow";
export const AGENCY_URL = "https://adsngrow.in";
export const AGENCY_SUPPORT_EMAIL = "support@adsngrow.in";

/**
 * The Lead Desk mark: a WhatsApp-style chat bubble carrying a rising arrow (conversations that
 * grow into customers). Same artwork as public/favicon.svg.
 */
export function LogoMark({ size = 36, className = "" }: { size?: number; className?: string }) {
  const id = useId().replace(/:/g, "");
  return (
    <svg
      width={size}
      height={size}
      viewBox="0 0 48 48"
      className={`shrink-0 ${className}`}
      role="img"
      aria-label={`${PRODUCT_NAME} logo`}
    >
      <defs>
        <linearGradient id={`ld-bg-${id}`} x1="0" y1="0" x2="48" y2="48" gradientUnits="userSpaceOnUse">
          <stop offset="0" stopColor="#6366f1" />
          <stop offset="1" stopColor="#4338ca" />
        </linearGradient>
      </defs>
      <rect width="48" height="48" rx="13" fill={`url(#ld-bg-${id})`} />
      <path
        d="M18 10.5h12a8.5 8.5 0 0 1 8.5 8.5v6a8.5 8.5 0 0 1-8.5 8.5h-8.6l-7.4 5.9v-6.6A8.5 8.5 0 0 1 9.5 25v-6A8.5 8.5 0 0 1 18 10.5z"
        fill="#ffffff"
      />
      <path
        d="M16 27.2l5.4-5.6 3.6 3 6.4-7.1"
        fill="none"
        stroke="#f47230"
        strokeWidth="3"
        strokeLinecap="round"
        strokeLinejoin="round"
      />
      <path d="M26.6 17.2h5v5" fill="none" stroke="#f47230" strokeWidth="3" strokeLinecap="round" strokeLinejoin="round" />
    </svg>
  );
}

/** Mark + product name + "by Adsngrow". `tone="dark"` for dark sidebars. */
export function BrandLockup({
  size = 36,
  tone = "auto",
  subtitle,
}: {
  size?: number;
  tone?: "auto" | "dark";
  /** replaces "by Adsngrow" under the name (e.g. "Admin console") */
  subtitle?: string;
}) {
  const nameClass = tone === "dark" ? "text-white" : "text-slate-900 dark:text-white";
  const subClass = tone === "dark" ? "text-indigo-200" : "text-slate-500 dark:text-slate-400";
  return (
    <span className="flex min-w-0 items-center gap-2.5">
      <LogoMark size={size} />
      <span className="min-w-0 leading-tight">
        <span className={`block truncate text-lg font-extrabold tracking-tight ${nameClass}`}>{PRODUCT_NAME}</span>
        <span className={`block truncate text-[11px] font-semibold tracking-wide ${subClass}`}>
          {subtitle ?? `by ${AGENCY_NAME}`}
        </span>
      </span>
    </span>
  );
}

/** Small "Built by Adsngrow" credit with a link to the agency. */
export function AgencyCredit({ tone = "auto", className = "" }: { tone?: "auto" | "dark"; className?: string }) {
  const text = tone === "dark" ? "text-slate-400" : "text-slate-500 dark:text-slate-400";
  const link = tone === "dark" ? "text-indigo-300 hover:text-white" : "text-indigo-600 hover:text-indigo-700 dark:text-indigo-400 dark:hover:text-indigo-300";
  return (
    <p className={`m-0 text-[11px] leading-snug ${text} ${className}`}>
      Built &amp; supported by{" "}
      <a href={AGENCY_URL} target="_blank" rel="noopener noreferrer" className={`font-semibold no-underline ${link}`}>
        {AGENCY_NAME}
      </a>
    </p>
  );
}
