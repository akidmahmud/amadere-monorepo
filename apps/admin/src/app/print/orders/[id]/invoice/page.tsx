"use client";

import { use } from "react";
import { useOrder } from "@/hooks/useOrders";
import { InvoiceDocument } from "@/components/orders/InvoiceDocument";
import {
  InvoiceSheet,
  fitsHalf,
  useAutoPrint,
  useInvoiceBrandingReady,
} from "@/components/orders/InvoiceSheet";

// No app shell here (this route is outside apps/admin/src/app/(shell)) —
// print/save-as-PDF is done via the browser's own print dialog rather than a
// server-generated PDF (no PDF library exists in this codebase; the browser
// already does this natively for both "Print invoice" and "Download
// invoice", the latter via the dialog's "Save as PDF" destination).
export default function InvoicePrintPage({ params }: { params: Promise<{ id: string }> }) {
  const { id } = use(params);
  const { data: order, isLoading } = useOrder(Number(id));

  const brandingReady = useInvoiceBrandingReady();
  useAutoPrint(!!order && brandingReady);

  if (isLoading || !brandingReady || !order) return <p className="p-8 text-sm text-muted">Loading…</p>;

  return (
    <InvoiceSheet centered={fitsHalf(order)}>
      <InvoiceDocument order={order} />
    </InvoiceSheet>
  );
}
