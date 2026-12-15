"use client";

import { Suspense } from "react";
import { useSearchParams } from "next/navigation";
import { useQueries } from "@tanstack/react-query";
import { proxyFetch } from "@/lib/api/proxy-client";
import { ADMIN_ORDERS_KEY, type AdminOrder } from "@/hooks/useOrders";
import { InvoiceDocument } from "@/components/orders/InvoiceDocument";
import {
  InvoiceSheet,
  fitsHalf,
  pairForPrint,
  useAutoPrint,
  useInvoiceBrandingReady,
} from "@/components/orders/InvoiceSheet";

// Prints the selected orders' invoices two per A4 landscape page (see
// pairForPrint), in the order selected — the browser's own print dialog then produces one combined PDF via "Save as
// PDF" (same no-PDF-library constraint as the single-order invoice page;
// this is the bulk equivalent of that same approach).
function BulkInvoicePrintPageInner() {
  const searchParams = useSearchParams();
  const ids = (searchParams.get("ids") ?? "")
    .split(",")
    .map((s) => Number(s))
    .filter((n) => Number.isFinite(n));

  const results = useQueries({
    queries: ids.map((id) => ({
      queryKey: [...ADMIN_ORDERS_KEY, "detail", id],
      queryFn: () => proxyFetch<AdminOrder>(`/admin/orders/${id}`),
    })),
  });

  const orders = results.map((r) => r.data).filter((o): o is AdminOrder => !!o);
  const allSettled = results.every((r) => r.isSuccess || r.isError);

  const brandingReady = useInvoiceBrandingReady();
  const ready = allSettled && brandingReady;
  useAutoPrint(ready && orders.length > 0);

  if (ids.length === 0) return <p className="p-8 text-sm text-muted">No orders selected.</p>;
  if (!ready) {
    const loaded = results.filter((r) => r.isSuccess).length;
    return <p className="p-8 text-sm text-muted">Loading invoices ({loaded}/{ids.length})…</p>;
  }
  if (orders.length === 0) return <p className="p-8 text-sm text-muted">Couldn't load any of the selected orders.</p>;

  return (
    <div>
      {pairForPrint(orders).map((page) => (
        <InvoiceSheet
          key={page[0].id}
          centered={page.length === 1 && fitsHalf(page[0])}
        >
          {page.map((order) => (
            <InvoiceDocument key={order.id} order={order} />
          ))}
        </InvoiceSheet>
      ))}
    </div>
  );
}

// useSearchParams() (for ?ids=) opts this page out of static rendering
// unless wrapped in Suspense — same reason apps/admin/src/app/(shell)/orders/new/page.tsx does this.
export default function BulkInvoicePrintPage() {
  return (
    <Suspense fallback={<p className="p-8 text-sm text-muted">Loading…</p>}>
      <BulkInvoicePrintPageInner />
    </Suspense>
  );
}
