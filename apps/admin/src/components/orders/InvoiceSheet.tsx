"use client";

import { useEffect, type ReactNode } from "react";
import { useInvoiceSettings } from "@/hooks/useInvoiceSettings";
import { useInvoiceTemplateSettings } from "@/hooks/useInvoiceTemplateSettings";

/** Up to this many product lines an invoice takes half the page width. */
const HALF_WIDTH_MAX_LINES = 3;

/**
 * Resolves the printed paper: A4 landscape, fixed font sizes, any height.
 *
 * 1–3 product lines: half width, the same invoice printed twice side by side
 * with a dashed cutting line. 4+ lines: one invoice across the full width.
 * Lines are counted, not units. Content is never scaled to fit: whatever is
 * taller than the paper flows onto further landscape pages, and the next
 * order always starts on a new one.
 */
export function InvoiceSheet({
  lineCount,
  children,
}: {
  lineCount: number;
  children: ReactNode;
}) {
  const half = lineCount <= HALF_WIDTH_MAX_LINES;
  return (
    <div className="invoice-sheet">
      <style>{SHEET_CSS}</style>
      <div className="invoice-slot">{children}</div>
      {half && <div className="invoice-slot invoice-slot-cut">{children}</div>}
    </div>
  );
}

// The padding lives on the slot, not in @page, so the cutting line lands on
// the exact middle of the paper; box-decoration-break repeats that padding on
// every page a long invoice continues onto. min-height is a hair under 210mm
// so rounding can't push out a blank page.
const SHEET_CSS = `
@page { size: A4 landscape; margin: 0; }
.invoice-sheet { display: flex; width: 297mm; min-height: 209mm; margin: 0 auto; background: #fff; }
.invoice-slot { flex: 1 1 0; min-width: 0; padding: 6mm 10mm; -webkit-box-decoration-break: clone; box-decoration-break: clone; }
.invoice-slot-cut { border-left: 1px dashed #9aa5a0; }
.invoice-slot thead { display: table-header-group; }
.invoice-slot tr, .invoice-keep { break-inside: avoid; }
@media screen {
  body { background: #e9ecea; }
  .invoice-sheet { margin: 16px auto; box-shadow: 0 1px 6px rgba(0,0,0,.15); }
}
@media print {
  html, body { margin: 0; background: #fff; }
  .invoice-sheet + .invoice-sheet { break-before: page; }
  /* Browsers drop background colours when printing unless told otherwise. */
  * { -webkit-print-color-adjust: exact !important; print-color-adjust: exact !important; }
}
`;

/** True once branding is in: printing earlier would print without the logo. */
export function useInvoiceBrandingReady(): boolean {
  const settings = useInvoiceSettings();
  const template = useInvoiceTemplateSettings();
  return !settings.isPending && !template.isPending;
}

/**
 * Opens the print dialog once `ready`, after fonts and images (logo, stamp)
 * have loaded, so line wrapping and page breaks are final. `?preview=1` skips
 * it: useful to just look at the layout.
 */
export function useAutoPrint(ready: boolean) {
  useEffect(() => {
    if (!ready || new URLSearchParams(window.location.search).has("preview"))
      return;
    let cancelled = false;
    const loaded = Promise.all([
      document.fonts.ready,
      ...Array.from(document.images, (img) => img.decode().catch(() => {})),
    ]);
    // A stuck image must not block printing for good.
    const timeout = new Promise((resolve) => setTimeout(resolve, 4000));
    void Promise.race([loaded, timeout]).then(() => {
      if (!cancelled) setTimeout(() => !cancelled && window.print(), 300);
    });
    return () => {
      cancelled = true;
    };
  }, [ready]);
}
