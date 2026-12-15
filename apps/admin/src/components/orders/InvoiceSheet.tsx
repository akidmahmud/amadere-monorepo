"use client";

import { useEffect, useRef, useState, type ReactNode } from "react";
import { useInvoiceSettings } from "@/hooks/useInvoiceSettings";
import { useInvoiceTemplateSettings } from "@/hooks/useInvoiceTemplateSettings";

/** Printable height of one A4 landscape page, 1mm short to absorb rounding. */
const PAGE_HEIGHT_PX = (209 * 96) / 25.4;

/** Sizes tried, largest first. Below 0.8 the small print gets hard to read. */
const ZOOM_STEPS = [1, 0.95, 0.9, 0.85, 0.8];

interface Fit {
  /** Fits one half of the page, so it stays vertical. */
  half: boolean;
  zoom: number;
}

/** Largest size at which this half-width slot fits half a page, else a whole one. */
function measureFit(slot: HTMLElement): Fit {
  const body = slot.firstElementChild as HTMLElement;
  const heights = ZOOM_STEPS.map((zoom) => {
    body.style.zoom = String(zoom);
    return { zoom, height: slot.getBoundingClientRect().height };
  });
  const half = heights.find((h) => h.height <= PAGE_HEIGHT_PX);
  if (half) return { half: true, zoom: half.zoom };
  // Two columns never balance perfectly and repeat the table header: keep 8% spare.
  const full = heights.find((h) => h.height <= PAGE_HEIGHT_PX * 2 * 0.92);
  return { half: false, zoom: full?.zoom ?? 1 };
}

/**
 * Lays invoices out on A4 landscape paper and opens the print dialog.
 *
 * Every invoice is first measured at half-page width, because product names,
 * addresses and terms decide its height, not the number of products:
 * - fits half a page, shrunk evenly by up to 20% if need be: stays vertical. Two different orders share a page, in
 *   the order given; one without a neighbour is centred.
 * - too tall: gets its own page and runs on from the left half into the right
 *   (`.invoice-columns`), then onto further pages at full size.
 */
export function InvoicePrint({ invoices }: { invoices: ReactNode[] }) {
  const measureRef = useRef<HTMLDivElement>(null);
  const [fits, setFits] = useState<Fit[] | null>(null);

  useEffect(() => {
    const root = measureRef.current;
    if (!root) return;
    let cancelled = false;
    void assetsLoaded().then(() => {
      if (cancelled) return;
      setFits(
        Array.from(root.children, (slot) => measureFit(slot as HTMLElement)),
      );
    });
    return () => {
      cancelled = true;
    };
  }, []);

  useAutoPrint(fits !== null);

  if (!fits)
    return (
      <>
        <style>{SHEET_CSS}</style>
        <div ref={measureRef} className="invoice-measure">
          {invoices.map((invoice, i) => (
            <div key={i} className="invoice-slot">
              <div>{invoice}</div>
            </div>
          ))}
        </div>
      </>
    );

  return (
    <div>
      <style>{SHEET_CSS}</style>
      {pairForPrint(fits).map((page) => (
        <div
          key={page[0]}
          className={`invoice-sheet ${page.length > 1 ? "" : fits[page[0]].half ? "invoice-centered" : "invoice-split"}`}
        >
          {page.map((i) => (
            <div key={i} className="invoice-slot">
              <div style={{ zoom: fits[i].zoom }}>{invoices[i]}</div>
            </div>
          ))}
        </div>
      ))}
    </div>
  );
}

/** Groups invoice indexes into pages: two neighbours that both fit share one. */
function pairForPrint(fits: Fit[]): number[][] {
  const pages: number[][] = [];
  fits.forEach((fit, i) => {
    const last = pages.at(-1);
    if (fit.half && last?.length === 1 && fits[last[0]].half) last.push(i);
    else pages.push([i]);
  });
  return pages;
}

// The padding lives on the slot, not in @page, so the cutting line lands on
// the exact middle of the paper; box-decoration-break repeats that padding on
// every page a long invoice continues onto. min-height is a hair under 210mm
// so rounding can't push out a blank page.
const SHEET_CSS = `
@page { size: A4 landscape; margin: 0; }
.invoice-measure { width: 148.5mm; height: 0; overflow: hidden; visibility: hidden; }
.invoice-sheet { display: flex; width: 297mm; min-height: 209mm; margin: 0 auto; background: #fff; }
.invoice-slot { flex: 1 1 0; min-width: 0; padding: 6mm 10mm; -webkit-box-decoration-break: clone; box-decoration-break: clone; }
.invoice-slot + .invoice-slot { border-left: 1px dashed #9aa5a0; }
.invoice-measure .invoice-slot { border-left: 0; }
.invoice-centered .invoice-slot { flex: 0 0 50%; margin: 0 auto; }
.invoice-split .invoice-columns { columns: 2; column-gap: 20mm; }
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

/** Fonts and images (logo, stamp) loaded, so heights and wrapping are final. */
function assetsLoaded(): Promise<unknown> {
  // Forces a layout, so fonts this text needs are already requested.
  void document.body.offsetHeight;
  const loaded = Promise.all([
    document.fonts.ready,
    ...Array.from(document.images, (img) => img.decode().catch(() => {})),
  ]);
  // A stuck image must not block printing for good.
  const timeout = new Promise((resolve) => setTimeout(resolve, 4000));
  return Promise.race([loaded, timeout]);
}

/**
 * Opens the print dialog once `ready`. `?preview=1` skips it: useful to just
 * look at the layout.
 */
function useAutoPrint(ready: boolean) {
  useEffect(() => {
    if (!ready || new URLSearchParams(window.location.search).has("preview"))
      return;
    let cancelled = false;
    void assetsLoaded().then(() => {
      if (!cancelled) setTimeout(() => !cancelled && window.print(), 300);
    });
    return () => {
      cancelled = true;
    };
  }, [ready]);
}
