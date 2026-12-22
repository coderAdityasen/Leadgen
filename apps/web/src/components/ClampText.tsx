import { useLayoutEffect, useRef, useState } from "react";

/**
 * Long text (message bodies, notes) shown in a fixed number of lines, so one long message
 * cannot stretch a table row or card. "Show more" appears only when something is cut off.
 */
export function ClampText({ text, lines = 3, className = "" }: { text: string; lines?: 2 | 3 | 4; className?: string }) {
  const ref = useRef<HTMLParagraphElement>(null);
  const [open, setOpen] = useState(false);
  const [cut, setCut] = useState(false);

  useLayoutEffect(() => {
    const el = ref.current;
    if (!el || open) return;
    const check = () => setCut(el.scrollHeight - el.clientHeight > 1);
    check();
    if (typeof ResizeObserver === "undefined") return;
    const ro = new ResizeObserver(check);
    ro.observe(el);
    return () => ro.disconnect();
  }, [text, open]);

  const clamp = lines === 2 ? "line-clamp-2" : lines === 4 ? "line-clamp-4" : "line-clamp-3";
  return (
    <div className="min-w-0">
      <p ref={ref} className={`m-0 whitespace-pre-wrap wrap-anywhere ${open ? "" : clamp} ${className}`}>
        {text}
      </p>
      {(cut || open) && (
        <button
          type="button"
          onClick={() => setOpen((v) => !v)}
          className="mt-1 text-xs font-semibold text-indigo-600 hover:underline dark:text-indigo-400"
          aria-expanded={open}
        >
          {open ? "Show less" : "Show more"}
        </button>
      )}
    </div>
  );
}
