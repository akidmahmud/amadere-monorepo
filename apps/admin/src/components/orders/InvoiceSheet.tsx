"use client";

import { Children, useEffect, type ReactNode } from "react";
import { useInvoiceSettings } from "@/hooks/useInvoiceSettings";
import { useInvoiceTemplateSettings } from "@/hooks/useInvoiceTemplateSettings";

/** An order with more product lines than this doesn't fit in half a page. */
export const HALF_WIDTH_MAX_LINES = 3;

export const fitsHalf = (order: { items: unknown[] }) =>
  order.items.length <= HALF_WIDTH_MAX_LINES;

/**
 * Splits a bulk print into pages: two different orders side by side, in the
 * order given. An order with 4+ product lines gets a page to itself. A short
 * one left without a neighbour keeps its half-page size (see `centered`).
 * Lines are counted, not units.
 */
export function pairForPrint<T extends { items: unknown[] }>(
  orders: T[],
): T[][] {
  const pages: T[][] = [];
  for (const order of orders) {
    const last = pages.at(-1);
    if (last?.length === 1 && fitsHalf(last[0]) && fitsHalf(order))
      last.push(order);
    else pages.push([order]);
  }
  return pages;
}

/**
 * Resolves the printed paper: A4 landscape, fixed font sizes, any height.
 *
 * One invoice takes the whole page, or with `centered` half its width in the
 * middle; two share it with a dashed cutting line down the middle. Content is never scaled to fit: whatever is taller than
 * the paper flows onto further landscape pages, and the next sheet always
 * starts on a new one.
 */
export function InvoiceSheet({
  centered = false,
  children,
}: {
  centered?: boolean;
  children: ReactNode;
}) {
  return (
    <div className={`invoice-sheet ${centered ? "invoice-centered" : ""}`}>
      <style>{SHEET_CSS}</style>
      {Children.map(children, (invoice) => (
        <div className="invoice-slot">{invoice}</div>
      ))}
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
.invoice-slot + .invoice-slot { border-left: 1px dashed #9aa5a0; }
.invoice-centered .invoice-slot { flex: 0 0 50%; margin: 0 auto; }
.invoice-columns { columns: 2; column-gap: 20mm; }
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
