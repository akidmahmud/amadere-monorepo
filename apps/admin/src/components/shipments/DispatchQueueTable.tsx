"use client";

import { useState } from "react";
import { useMutation, useQueryClient } from "@tanstack/react-query";
import { proxyFetch } from "@/lib/api/proxy-client";
import { useCan } from "@/hooks/useAdminAuth";
import {
  useCancelShipment,
  useCourierBalance,
  useDispatchBulkShipment,
  useDispatchShipment,
  useShipmentQueue,
  useTrackShipment,
  type ShipmentProvider,
  type ShipmentQueueRow,
} from "@/hooks/useShipments";
import { useFraudCheck } from "@/hooks/useFraud";
import { useBulkOrderAction } from "@/hooks/useOrderManager";
import { OrderDetailModal, type OrderDetailModalRow } from "@/components/OrderDetailModal";
import { ConfirmDialog } from "@/components/ConfirmDialog";

// 10000 = "All" (the server's cap for this list).
const ALL = 10000;
const PAGE_SIZES = [10, 30, 50, 100, ALL];

const ORDER_STATUS_PILL: Record<string, string> = {
  PENDING: "bg-surface-2 text-secondary",
  CONFIRMED: "bg-[#e8f0fe] text-[#2570eb]",
  PROCESSING: "bg-[#fdf1dc] text-[#e0821c]",
  HOLD: "bg-[#feeaec] text-[#e8465e]",
  COMPLETED: "bg-[#e3f7ee] text-[#16a06d]",
  CANCELED: "bg-surface-2 text-secondary",
  PARTIALLY_RETURNED: "bg-[#fdf1dc] text-[#e0821c]",
  RETURNED: "bg-[#feeaec] text-[#e8465e]",
};

const SHIPMENT_STATUS_LABEL: Record<string, string> = {
  PENDING: "Pending",
  DISPATCHED: "In review",
  IN_TRANSIT: "In transit",
  DELIVERED: "Delivered",
  PARTIALLY_DELIVERED: "Partially delivered",
  RETURNED: "Returned",
  CANCELED: "Canceled",
  FAILED: "Failed",
};

const SHIPMENT_STATUS_PILL: Record<string, string> = {
  PENDING: "bg-surface-2 text-secondary",
  DISPATCHED: "bg-[#fdf1dc] text-[#e0821c]",
  IN_TRANSIT: "bg-[#e8f0fe] text-[#2570eb]",
  DELIVERED: "bg-[#e3f7ee] text-[#16a06d]",
  PARTIALLY_DELIVERED: "bg-[#fdf1dc] text-[#e0821c]",
  RETURNED: "bg-[#feeaec] text-[#e8465e]",
  CANCELED: "bg-surface-2 text-secondary",
  FAILED: "bg-[#feeaec] text-[#e8465e]",
};

function Pill({ children, className }: { children: React.ReactNode; className: string }) {
  return <span className={`inline-flex items-center whitespace-nowrap rounded-[6px] px-2.5 py-1 text-[0.68rem] font-bold ${className}`}>{children}</span>;
}

// Reference site's per-row phone lookup ("Fraud Check" column) — reuses the
// existing net-profit/fraud phone-check endpoint instead of building a new
// one; lazy (only fetches once clicked) so opening the queue doesn't fire
// N fraud lookups for every row on screen.
function FraudCheckCell({ phone }: { phone: string | null }) {
  const [checked, setChecked] = useState(false);
  const { data, isLoading } = useFraudCheck(checked && phone ? phone : "");

  if (!phone) return <span className="text-muted">—</span>;

  return (
    <div className="flex flex-col gap-1">
      <div className="flex items-center gap-1.5">
        <span className="whitespace-nowrap text-[0.75rem] font-semibold text-text">{phone}</span>
        <button
          type="button"
          onClick={() => setChecked(true)}
          disabled={checked && (isLoading || !!data)}
          className="rounded-[6px] px-1.5 py-0.5 text-[0.68rem] font-bold text-brand-500 hover:bg-brand-50 disabled:opacity-0"
        >
          Check
        </button>
      </div>
      {checked && isLoading && <span className="text-[0.68rem] text-muted">Checking…</span>}
      {checked && data && (
        <Pill
          className={
            data.riskLevel === "HIGH"
              ? "bg-[#feeaec] text-[#e8465e]"
              : data.riskLevel === "MEDIUM"
                ? "bg-[#fdf1dc] text-[#e0821c]"
                : "bg-[#e3f7ee] text-[#16a06d]"
          }
        >
          {data.delivered}/{data.totalOrders} delivered
          {data.successRate !== null ? ` (${(data.successRate * 100).toFixed(2)}%)` : ""}
        </Pill>
      )}
    </div>
  );
}

// Editable "Amount" cell — the reference's own dispatch queue lets staff
// review/adjust the COD amount before sending; defaults to the order's
// computed pending-COD amount, blank/disabled once a shipment already
// exists (the amount was already locked in at dispatch time).
function AmountCell({ row, value, onChange }: { row: ShipmentQueueRow; value: string; onChange: (v: string) => void }) {
  if (row.shipment) {
    return <span className="text-muted">—</span>;
  }
  if (row.pendingCodAmount === null) {
    return <span className="text-muted">Not COD</span>;
  }
  return (
    <input
      type="number"
      value={value}
      onChange={(e) => onChange(e.target.value)}
      className="h-8 w-24 rounded-inner border border-border bg-surface px-2 text-[0.78rem] text-text outline-none focus:border-brand-500"
    />
  );
}

type SortField = "none" | "orderNumber" | "createdAt" | "status" | "deliveryStatus" | "totalAmount";
type SortDirection = "asc" | "desc";

const ORDER_STATUS_RANK: Record<string, number> = {
  PENDING: 1,
  CONFIRMED: 2,
  PROCESSING: 3,
  HOLD: 4,
  PARTIALLY_RETURNED: 5,
  COMPLETED: 6,
  RETURNED: 7,
  CANCELED: 8,
};

const DELIVERY_STATUS_RANK: Record<string, number> = {
  UNSENT: 0,
  PENDING: 1,
  DISPATCHED: 2,
  IN_TRANSIT: 3,
  DELIVERED: 4,
  PARTIALLY_DELIVERED: 5,
  RETURNED: 6,
  CANCELED: 7,
  FAILED: 8,
};

// An order in a terminal state must never be handed to a courier. The Send
// button used to key off `!row.shipment` alone, so a canceled order — which by
// definition has no shipment — still rendered a live Send button and would
// happily dispatch. The same guard filters bulk send, so a canceled order
// cannot be swept up in "Send selected" either. The row checkbox stays
// enabled on purpose — bulk print and bulk delete are still valid on a
// canceled order, it is only dispatch that must not be.
const NON_DISPATCHABLE_ORDER_STATUSES = new Set([
  "CANCELED",
  "RETURNED",
  "PARTIALLY_RETURNED",
]);

function isDispatchable(row: ShipmentQueueRow): boolean {
  return !NON_DISPATCHABLE_ORDER_STATUSES.has(row.status as unknown as string);
}

function getDeliveryStatusKey(row: ShipmentQueueRow): string {
  if (!row.shipment) return "UNSENT";
  return (row.shipment.status as unknown as string) || "UNSENT";
}

// Courier-side statuses that mean "the courier has NOT taken this parcel
// into operations yet" — the parcel has an ID but isn't in their portal, so
// staff need to chase it rather than wait. Everything else renders muted.
const NEEDS_COURIER_ATTENTION = new Set(["in_review", "hold", "unknown"]);

/** Set on a wholesale order's Steadfast parcel (not in the generated schema yet). */
const wholesaleOf = (r: ShipmentQueueRow) =>
  (r as ShipmentQueueRow & { wholesale?: { channel: string | null } | null }).wholesale ?? null;

export function DispatchQueueTable() {
  // Deleting orders is its own right; wholesale parcels (removed from this list only) follow shipment rights.
  const canDelete = useCan("order.delete");
  const [page, setPage] = useState(1);
  const [pageSize, setPageSize] = useState(30);
  const [searchInput, setSearchInput] = useState("");
  const [search, setSearch] = useState("");
  const [selected, setSelected] = useState<Set<number>>(new Set());
  // Wholesale rows' ids are wholesale order ids, so they get their own set.
  const [wsSelected, setWsSelected] = useState<Set<number>>(new Set());
  const selectedCount = selected.size + wsSelected.size;
  const [amountOverrides, setAmountOverrides] = useState<Record<number, string>>({});
  const [balanceProvider] = useState<ShipmentProvider>("STEADFAST");
  const [bulkProvider, setBulkProvider] = useState<ShipmentProvider>("STEADFAST");
  const [detailRow, setDetailRow] = useState<OrderDetailModalRow | null>(null);
  const [deleteTarget, setDeleteTarget] = useState<ShipmentQueueRow | "bulk" | null>(null);

  // Status sorting and filtering state
  const [orderStatusFilter, setOrderStatusFilter] = useState<string>("ALL");
  const [deliveryStatusFilter, setDeliveryStatusFilter] = useState<string>("ALL");
  const [sortField, setSortField] = useState<SortField>("none");
  const [sortDirection, setSortDirection] = useState<SortDirection>("asc");

  const qc = useQueryClient();
  const { data, isLoading, refetch, isFetching } = useShipmentQueue({ page, pageSize, search });
  const balance = useCourierBalance(balanceProvider);
  const dispatch = useDispatchShipment();
  const dispatchBulk = useDispatchBulkShipment();
  const track = useTrackShipment();
  const cancel = useCancelShipment();
  const bulkOrderAction = useBulkOrderAction();
  // Wholesale parcels: removed from this list only; the order stays in Wholesale.
  const removeWholesale = useMutation({
    mutationFn: (wholesaleOrderIds: number[]) =>
      proxyFetch("/admin/shipments/wholesale/remove", {
        method: "POST",
        body: JSON.stringify({ wholesaleOrderIds }),
      }),
  });

  const rawRows = data?.items ?? [];
  const total = data?.total ?? 0;

  // Filter rows by selected statuses
  const filteredRows = rawRows.filter((row) => {
    if (orderStatusFilter !== "ALL" && (row.status as unknown as string) !== orderStatusFilter) {
      return false;
    }
    if (deliveryStatusFilter !== "ALL") {
      const delKey = getDeliveryStatusKey(row);
      if (deliveryStatusFilter === "UNSENT" && row.shipment) return false;
      if (deliveryStatusFilter !== "UNSENT" && delKey !== deliveryStatusFilter) return false;
    }
    return true;
  });

  // Sort rows based on selected field and direction
  const rows = [...filteredRows].sort((a, b) => {
    if (sortField === "none") return 0;

    let comp = 0;
    if (sortField === "status") {
      const rankA = ORDER_STATUS_RANK[a.status as unknown as string] ?? 99;
      const rankB = ORDER_STATUS_RANK[b.status as unknown as string] ?? 99;
      comp = rankA - rankB;
    } else if (sortField === "deliveryStatus") {
      const rankA = DELIVERY_STATUS_RANK[getDeliveryStatusKey(a)] ?? 99;
      const rankB = DELIVERY_STATUS_RANK[getDeliveryStatusKey(b)] ?? 99;
      comp = rankA - rankB;
    } else if (sortField === "orderNumber") {
      comp = a.orderNumber.localeCompare(b.orderNumber);
    } else if (sortField === "createdAt") {
      comp = new Date(a.createdAt).getTime() - new Date(b.createdAt).getTime();
    } else if (sortField === "totalAmount") {
      comp = Number(a.totalAmount) - Number(b.totalAmount);
    }

    return sortDirection === "asc" ? comp : -comp;
  });

  const totalPages = Math.max(1, Math.ceil(total / pageSize));
  const start = total === 0 ? 0 : (page - 1) * pageSize + 1;
  const end = Math.min(page * pageSize, total);

  function handleSort(field: SortField) {
    if (sortField === field) {
      if (sortDirection === "asc") {
        setSortDirection("desc");
      } else {
        setSortField("none");
      }
    } else {
      setSortField(field);
      setSortDirection("asc");
    }
  }

  function toggleOne(id: number) {
    const next = new Set(selected);
    next.has(id) ? next.delete(id) : next.add(id);
    setSelected(next);
  }
  function toggleWs(id: number) {
    const next = new Set(wsSelected);
    next.has(id) ? next.delete(id) : next.add(id);
    setWsSelected(next);
  }
  function toggleAll() {
    if (selectedCount === rows.length) {
      setSelected(new Set());
      setWsSelected(new Set());
      return;
    }
    setSelected(new Set(rows.filter((r) => !wholesaleOf(r)).map((r) => r.id)));
    setWsSelected(new Set(rows.filter((r) => wholesaleOf(r)).map((r) => r.id)));
  }

  function sendOne(row: ShipmentQueueRow) {
    const override = amountOverrides[row.id];
    dispatch.mutate({
      orderId: row.id,
      provider: bulkProvider,
      codAmountOverride: override !== undefined && override !== "" ? Number(override) : undefined,
    });
  }

  function sendSelected() {
    // Filter here as well as disabling the checkbox: a selection made before a
    // refetch flipped an order to canceled would otherwise still dispatch it.
    const dispatchable = rows
      .filter((r) => selected.has(r.id) && isDispatchable(r) && !r.shipment)
      .map((r) => r.id);
    if (dispatchable.length === 0) return;
    dispatchBulk.mutate(
      { orderIds: dispatchable, provider: bulkProvider },
      { onSuccess: () => setSelected(new Set()) },
    );
  }

  function printSelected(type: "invoice" | "label") {
    if (selected.size === 0) return;
    const path = type === "invoice" ? "/print/orders/bulk-invoice" : "/print/orders/bulk-label";
    window.open(`${path}?ids=${[...selected].join(",")}`, "_blank");
  }

  async function confirmDelete() {
    const single = deleteTarget !== "bulk" ? deleteTarget : null;
    const orderIds =
      deleteTarget === "bulk" ? [...selected] : single && !wholesaleOf(single) ? [single.id] : [];
    const wsIds =
      deleteTarget === "bulk" ? [...wsSelected] : single && wholesaleOf(single) ? [single.id] : [];
    if (orderIds.length === 0 && wsIds.length === 0) return;
    try {
      if (orderIds.length) await bulkOrderAction.mutateAsync({ orderIds, action: "delete" });
      if (wsIds.length) await removeWholesale.mutateAsync(wsIds);
    } finally {
      qc.invalidateQueries({ queryKey: ["admin-shipments"] });
      setSelected(new Set());
      setWsSelected(new Set());
      setDeleteTarget(null);
    }
  }

  return (
    <div className="flex flex-col gap-3 rounded-card border border-border bg-surface p-[18px_18px_14px] shadow-card">
      {/* Top Bar: Prominent Search Bar & Status Indicators */}
      <div className="flex flex-wrap items-center justify-between gap-3 pb-3 border-b border-border">
        {/* Prominent Search Bar */}
        <div className="relative flex-1 max-w-md">
          <input
            type="text"
            placeholder="Search by order #, phone, recipient name…"
            value={searchInput}
            onChange={(e) => setSearchInput(e.target.value)}
            onKeyDown={(e) => {
              if (e.key === "Enter") {
                setSearch(searchInput);
                setPage(1);
              }
            }}
            className="h-10 w-full rounded-inner border border-border bg-surface pl-9 pr-8 text-xs text-text outline-none focus:border-brand-500 transition-colors"
          />
          <svg
            className="absolute left-3 top-1/2 -translate-y-1/2 text-muted pointer-events-none"
            viewBox="0 0 24 24"
            width="15"
            height="15"
            fill="none"
            stroke="currentColor"
            strokeWidth="2"
          >
            <circle cx="11" cy="11" r="8" />
            <line x1="21" y1="21" x2="16.65" y2="16.65" />
          </svg>
          {searchInput && (
            <button
              type="button"
              onClick={() => {
                setSearchInput("");
                setSearch("");
                setPage(1);
              }}
              className="absolute right-2.5 top-1/2 -translate-y-1/2 text-muted hover:text-text p-0.5"
            >
              ✕
            </button>
          )}
        </div>

        {/* Courier Balance & Reload Actions */}
        <div className="flex items-center gap-2.5">
          <div className="flex h-10 items-center gap-1.5 rounded-inner border border-border px-3 text-xs font-bold text-text bg-surface-2">
            <span className="text-muted">Steadfast Balance:</span>
            {balance.isLoading ? (
              <span>…</span>
            ) : balance.data && !balance.data.unavailable ? (
              <span className="text-success font-mono font-extrabold">৳{balance.data.balance}</span>
            ) : (
              <span className="text-muted">unavailable</span>
            )}
          </div>
          <button
            type="button"
            onClick={() => refetch()}
            disabled={isFetching}
            className="h-10 rounded-inner border border-border px-3.5 text-xs font-bold text-text hover:bg-surface-2 transition-colors"
          >
            {isFetching ? "Reloading…" : "Reload"}
          </button>
        </div>
      </div>

      {/* Row 2: Sort, Filter & Bulk Actions Toolbar */}
      <div className="flex flex-wrap items-center gap-2.5">
        <select
          value={bulkProvider}
          onChange={(e) => setBulkProvider(e.target.value as ShipmentProvider)}
          className="h-[38px] rounded-inner border border-border bg-surface px-2.5 text-[0.75rem] font-semibold text-secondary outline-none"
        >
          <option value="STEADFAST">Steadfast</option>
          <option value="PATHAO">Pathao</option>
          <option value="REDX">RedX</option>
        </select>

        {/* Sort By Selector */}
        <select
          value={sortField !== "none" ? `${sortField}-${sortDirection}` : "none"}
          onChange={(e) => {
            const val = e.target.value;
            if (val === "none") {
              setSortField("none");
            } else {
              const [f, d] = val.split("-") as [SortField, SortDirection];
              setSortField(f);
              setSortDirection(d);
            }
          }}
          className="h-[38px] rounded-inner border border-border bg-surface px-2.5 text-[0.75rem] font-bold text-brand-500 outline-none focus:border-brand-500"
        >
          <option value="none">Sort: Default (Newest)</option>
          <option value="status-asc">Sort: Order Status (Pending → Canceled)</option>
          <option value="status-desc">Sort: Order Status (Canceled → Pending)</option>
          <option value="deliveryStatus-asc">Sort: Delivery Status (Unsent → Delivered)</option>
          <option value="deliveryStatus-desc">Sort: Delivery Status (Delivered → Unsent)</option>
          <option value="createdAt-asc">Sort: Date (Oldest First)</option>
          <option value="createdAt-desc">Sort: Date (Newest First)</option>
        </select>

        {/* Order Status Filter */}
        <select
          value={orderStatusFilter}
          onChange={(e) => setOrderStatusFilter(e.target.value)}
          className="h-[38px] rounded-inner border border-border bg-surface px-2.5 text-[0.75rem] font-semibold text-secondary outline-none focus:border-brand-500"
        >
          <option value="ALL">All Order Statuses</option>
          <option value="PENDING">Pending</option>
          <option value="CONFIRMED">Confirmed</option>
          <option value="PROCESSING">Processing</option>
          <option value="HOLD">Hold</option>
          <option value="COMPLETED">Completed</option>
          <option value="CANCELED">Canceled</option>
          <option value="RETURNED">Returned</option>
        </select>

        {/* Delivery Status Filter */}
        <select
          value={deliveryStatusFilter}
          onChange={(e) => setDeliveryStatusFilter(e.target.value)}
          className="h-[38px] rounded-inner border border-border bg-surface px-2.5 text-[0.75rem] font-semibold text-secondary outline-none focus:border-brand-500"
        >
          <option value="ALL">All Delivery Statuses</option>
          <option value="UNSENT">Unsent (Not Dispatched)</option>
          <option value="DISPATCHED">In Review (Dispatched)</option>
          <option value="IN_TRANSIT">In Transit</option>
          <option value="DELIVERED">Delivered</option>
          <option value="RETURNED">Returned</option>
          <option value="CANCELED">Canceled</option>
          <option value="FAILED">Failed</option>
        </select>

        <button
          type="button"
          disabled={selected.size === 0 || dispatchBulk.isPending}
          onClick={sendSelected}
          className="h-[38px] rounded-inner bg-brand-500 px-3 text-[0.76rem] font-bold text-white hover:bg-brand-600 disabled:opacity-40"
        >
          {dispatchBulk.isPending ? "Sending…" : `Send selected (${selected.size})`}
        </button>
        <button
          type="button"
          disabled={selected.size === 0}
          onClick={() => printSelected("invoice")}
          className="h-[38px] rounded-inner border border-border px-3 text-[0.76rem] font-bold text-text hover:bg-surface-2 disabled:opacity-40"
        >
          Print invoices
        </button>
        <button
          type="button"
          disabled={selected.size === 0}
          onClick={() => printSelected("label")}
          className="h-[38px] rounded-inner border border-border px-3 text-[0.76rem] font-bold text-text hover:bg-surface-2 disabled:opacity-40"
        >
          Print labels
        </button>
        {canDelete && (
        <button
          type="button"
          disabled={selectedCount === 0}
          onClick={() => setDeleteTarget("bulk")}
          className="h-[38px] rounded-inner border border-danger/30 bg-danger/5 px-3 text-[0.76rem] font-bold text-danger hover:bg-danger/10 disabled:opacity-40"
        >
          Delete selected
        </button>
        )}
      </div>

      <div className="mt-3 overflow-x-auto">
        <table className="w-full border-collapse">
          <thead>
            <tr>
              <th className="w-[34px] rounded-l-[8px] bg-[#f7f9fc] px-2.5 py-[11px]">
                <input type="checkbox" checked={rows.length > 0 && selectedCount === rows.length} onChange={toggleAll} className="h-4 w-4 accent-brand-500" />
              </th>
              <th
                onClick={() => handleSort("orderNumber")}
                className="cursor-pointer select-none whitespace-nowrap bg-[#f7f9fc] px-2.5 py-[11px] text-left text-[0.73rem] font-bold text-secondary hover:text-brand-500 transition-colors"
              >
                Order {sortField === "orderNumber" ? (sortDirection === "asc" ? "▲" : "▼") : ""}
              </th>
              <th
                onClick={() => handleSort("createdAt")}
                className="cursor-pointer select-none whitespace-nowrap bg-[#f7f9fc] px-2.5 py-[11px] text-left text-[0.73rem] font-bold text-secondary hover:text-brand-500 transition-colors"
              >
                Date {sortField === "createdAt" ? (sortDirection === "asc" ? "▲" : "▼") : ""}
              </th>
              <th
                onClick={() => handleSort("status")}
                className="cursor-pointer select-none whitespace-nowrap bg-[#f7f9fc] px-2.5 py-[11px] text-left text-[0.73rem] font-bold text-secondary hover:text-brand-500 transition-colors"
              >
                <div className="inline-flex items-center gap-1">
                  <span>Status</span>
                  <span className="text-brand-500 font-extrabold">{sortField === "status" ? (sortDirection === "asc" ? "▲" : "▼") : "↕"}</span>
                </div>
              </th>
              <th className="whitespace-nowrap bg-[#f7f9fc] px-2.5 py-[11px] text-left text-[0.73rem] font-bold text-secondary">Fraud Check</th>
              <th className="whitespace-nowrap bg-[#f7f9fc] px-2.5 py-[11px] text-left text-[0.73rem] font-bold text-secondary">Amount</th>
              <th className="whitespace-nowrap bg-[#f7f9fc] px-2.5 py-[11px] text-left text-[0.73rem] font-bold text-secondary">Send</th>
              <th className="whitespace-nowrap bg-[#f7f9fc] px-2.5 py-[11px] text-left text-[0.73rem] font-bold text-secondary">Print</th>
              <th className="whitespace-nowrap bg-[#f7f9fc] px-2.5 py-[11px] text-left text-[0.73rem] font-bold text-secondary">Consignment ID</th>
              <th
                onClick={() => handleSort("deliveryStatus")}
                className="cursor-pointer select-none whitespace-nowrap bg-[#f7f9fc] px-2.5 py-[11px] text-left text-[0.73rem] font-bold text-secondary hover:text-brand-500 transition-colors"
              >
                <div className="inline-flex items-center gap-1">
                  <span>Delivery Status</span>
                  <span className="text-brand-500 font-extrabold">{sortField === "deliveryStatus" ? (sortDirection === "asc" ? "▲" : "▼") : "↕"}</span>
                </div>
              </th>
              <th
                onClick={() => handleSort("totalAmount")}
                className="cursor-pointer select-none whitespace-nowrap bg-[#f7f9fc] px-2.5 py-[11px] text-left text-[0.73rem] font-bold text-secondary hover:text-brand-500 transition-colors"
              >
                Total {sortField === "totalAmount" ? (sortDirection === "asc" ? "▲" : "▼") : ""}
              </th>
              <th className="rounded-r-[8px] whitespace-nowrap bg-[#f7f9fc] px-2.5 py-[11px] text-left text-[0.73rem] font-bold text-secondary">Actions</th>
            </tr>
          </thead>
          <tbody>
            {!isLoading && rows.length === 0 && (
              <tr>
                <td colSpan={12} className="px-2.5 py-8 text-center text-sm text-muted">
                  No orders match these filters.
                </td>
              </tr>
            )}
            {rows.map((row) => {
              // A wholesale order's Steadfast parcel: its id is the wholesale
              // order's, so the retail-order actions (select, open, print,
              // delete) don't apply. Track/Cancel work by shipment id.
              const ws = wholesaleOf(row);
              return (
              <tr key={ws ? `w${row.id}` : row.id} className="border-b border-[#f1f5fa] last:border-b-0 hover:bg-[#fafcfe]">
                <td className="px-2.5 py-3 align-middle">
                  <input
                    type="checkbox"
                    checked={ws ? wsSelected.has(row.id) : selected.has(row.id)}
                    onChange={() => (ws ? toggleWs(row.id) : toggleOne(row.id))}
                    className="h-4 w-4 accent-brand-500"
                  />
                </td>
                <td className="px-2.5 py-3 align-middle whitespace-nowrap">
                  {ws ? (
                    <a href="/wholesale" className="font-bold text-brand-500 hover:underline">{row.orderNumber}</a>
                  ) : (
                  <button
                    type="button"
                    onClick={() =>
                      setDetailRow({ id: row.id, orderNumber: row.orderNumber, shipmentId: row.shipment?.id ?? null, shippingPhone: row.shippingPhone })
                    }
                    className="font-bold text-brand-500 hover:underline"
                  >
                    {row.orderNumber}
                  </button>
                  )}
                  {ws && (
                    <Pill className="ml-1.5 bg-[#efe9fd] text-[#6d3fd6]">
                      {ws.channel ? `Wholesale · ${ws.channel}` : "Wholesale"}
                    </Pill>
                  )}
                  {row.recipientName && <div className="text-[0.7rem] text-muted">{row.recipientName}</div>}
                </td>
                <td className="px-2.5 py-3 align-middle whitespace-nowrap text-[0.78rem] text-text">
                  {new Date(row.createdAt).toLocaleDateString("en", { month: "short", day: "numeric", year: "numeric" })}
                </td>
                <td className="px-2.5 py-3 align-middle">
                  <Pill className={ORDER_STATUS_PILL[row.status as unknown as string] ?? "bg-surface-2 text-secondary"}>
                    {row.status as unknown as string}
                  </Pill>
                </td>
                <td className="px-2.5 py-3 align-middle">
                  <FraudCheckCell phone={row.shippingPhone} />
                </td>
                <td className="px-2.5 py-3 align-middle">
                  <AmountCell
                    row={row}
                    value={amountOverrides[row.id] ?? row.pendingCodAmount ?? ""}
                    onChange={(v) => setAmountOverrides((prev) => ({ ...prev, [row.id]: v }))}
                  />
                </td>
                <td className="px-2.5 py-3 align-middle whitespace-nowrap">
                  {row.shipment ? (
                    <div className="flex items-center gap-1">
                      <Pill className="bg-[#e3f7ee] text-[#16a06d]">Sent</Pill>
                      <button
                        type="button"
                        title="Refresh tracking from courier"
                        disabled={track.isPending}
                        onClick={() => track.mutate(row.shipment!.id)}
                        className="rounded-[6px] px-1.5 py-0.5 text-[0.68rem] font-bold text-brand-500 hover:bg-brand-50"
                      >
                        Refresh
                      </button>
                      <button
                        type="button"
                        title="Cancel shipment"
                        disabled={cancel.isPending}
                        onClick={() => {
                          const reasonCode = prompt("Cancellation reason (e.g. customer-requested):");
                          if (reasonCode) cancel.mutate({ id: row.shipment!.id, reasonCode });
                        }}
                        className="rounded-[6px] px-1.5 py-0.5 text-[0.68rem] font-bold text-[#e8465e] hover:bg-[#feeaec]"
                      >
                        Cancel
                      </button>
                    </div>
                  ) : (
                    <button
                      type="button"
                      disabled={dispatch.isPending || !isDispatchable(row)}
                      title={
                        isDispatchable(row)
                          ? undefined
                          : `Cannot send a ${String(row.status).toLowerCase().replace(/_/g, " ")} order`
                      }
                      onClick={() => sendOne(row)}
                      className="h-8 rounded-inner bg-brand-500 px-3 text-[0.74rem] font-bold text-white hover:bg-brand-600 disabled:cursor-not-allowed disabled:opacity-40 disabled:hover:bg-brand-500"
                    >
                      Send
                    </button>
                  )}
                </td>
                <td className="px-2.5 py-3 align-middle whitespace-nowrap">
                  {ws ? (
                    <span className="text-muted">—</span>
                  ) : (
                  <a href={`/print/orders/${row.id}/invoice`} target="_blank" rel="noreferrer" className="font-bold text-brand-500 hover:underline">
                    Print
                  </a>
                  )}
                </td>
                <td className="px-2.5 py-3 align-middle whitespace-nowrap text-[0.78rem] text-text">
                  {row.shipment?.consignmentId ?? row.shipment?.trackingCode ?? "—"}
                </td>
                <td className="px-2.5 py-3 align-middle whitespace-nowrap">
                  {row.shipment ? (
                    <>
                      <Pill className={SHIPMENT_STATUS_PILL[row.shipment.status as unknown as string] ?? "bg-surface-2 text-secondary"}>
                        {SHIPMENT_STATUS_LABEL[row.shipment.status as unknown as string] ?? (row.shipment.status as unknown as string)}
                      </Pill>
                      {/* The courier's own word, because our ShipmentStatus
                          collapses Steadfast's "in_review" (created, but not
                          accepted into their system — won't show in their
                          portal, and some sit like this for days) into the
                          same PENDING as "pending" (accepted, awaiting
                          pickup). Amber flags the ones worth chasing. */}
                      {row.shipment.courierStatus && (
                        <div
                          className={`mt-1 text-[0.68rem] font-semibold ${
                            NEEDS_COURIER_ATTENTION.has(row.shipment.courierStatus) ? "text-amber-600" : "text-muted"
                          }`}
                          title={`Courier reported: ${row.shipment.courierStatus}`}
                        >
                          {row.shipment.courierStatus.replace(/_/g, " ")}
                        </div>
                      )}
                    </>
                  ) : (
                    <span className="text-muted">—</span>
                  )}
                </td>
                <td className="px-2.5 py-3 align-middle whitespace-nowrap font-bold text-text">৳{row.totalAmount}</td>
                <td className="px-2.5 py-3 align-middle whitespace-nowrap">
                  {(ws || canDelete) && (
                  <button
                    type="button"
                    title={ws ? "Remove from Shipments" : "Delete order"}
                    onClick={() => setDeleteTarget(row)}
                    className="grid h-8 w-8 place-items-center rounded-inner border border-danger/30 text-danger hover:bg-danger/10"
                  >
                    <svg viewBox="0 0 24 24" width="14" height="14" fill="none" stroke="currentColor" strokeWidth={2} strokeLinecap="round" strokeLinejoin="round">
                      <path d="M3 6h18" />
                      <path d="M8 6V4a2 2 0 0 1 2-2h4a2 2 0 0 1 2 2v2" />
                      <path d="M19 6v14a2 2 0 0 1-2 2H7a2 2 0 0 1-2-2V6" />
                    </svg>
                  </button>
                  )}
                </td>
              </tr>
              );
            })}
          </tbody>
        </table>
      </div>

      <div className="mt-3.5 flex flex-wrap items-center justify-between gap-3.5">
        <div className="text-[0.76rem] font-semibold text-secondary">
          {total === 0 ? "No orders" : `Showing ${start} to ${end} of ${total} orders`}
        </div>
        <div className="flex items-center gap-1.5">
          <button
            type="button"
            disabled={page <= 1}
            onClick={() => setPage(page - 1)}
            className="grid h-[30px] w-[30px] place-items-center rounded-[8px] border border-border text-text disabled:opacity-40"
          >
            <svg viewBox="0 0 24 24" width="12" height="12" fill="none" stroke="currentColor" strokeWidth={2.5} strokeLinecap="round" strokeLinejoin="round">
              <polyline points="15 18 9 12 15 6" />
            </svg>
          </button>
          <span className="px-2 text-[0.76rem] font-semibold text-secondary">
            Page {page} of {totalPages}
          </span>
          <button
            type="button"
            disabled={page >= totalPages}
            onClick={() => setPage(page + 1)}
            className="grid h-[30px] w-[30px] place-items-center rounded-[8px] border border-border text-text disabled:opacity-40"
          >
            <svg viewBox="0 0 24 24" width="12" height="12" fill="none" stroke="currentColor" strokeWidth={2.5} strokeLinecap="round" strokeLinejoin="round">
              <polyline points="9 18 15 12 9 6" />
            </svg>
          </button>
          <select
            value={pageSize}
            onChange={(e) => {
              setPageSize(Number(e.target.value));
              setPage(1);
            }}
            className="h-[30px] rounded-[8px] border border-border bg-surface px-2 text-[0.72rem] font-semibold text-secondary outline-none"
          >
            {PAGE_SIZES.map((s) => (
              <option key={s} value={s}>
                {s === ALL ? "All" : `${s} / page`}
              </option>
            ))}
          </select>
        </div>
      </div>

      {detailRow && <OrderDetailModal row={detailRow} onClose={() => setDetailRow(null)} />}
      <ConfirmDialog
        open={deleteTarget !== null}
        onClose={() => setDeleteTarget(null)}
        onConfirm={confirmDelete}
        pending={bulkOrderAction.isPending || removeWholesale.isPending}
        title={deleteTarget === "bulk" ? `Delete ${selectedCount} order(s)?` : `Delete order #${deleteTarget?.orderNumber}?`}
        description={
          (deleteTarget === "bulk" ? selected.size > 0 : !!deleteTarget && !wholesaleOf(deleteTarget))
            ? `This moves the order to Deleted Orders, not a permanent delete — it can be restored from there at any time.${
                deleteTarget === "bulk" && wsSelected.size ? " Wholesale parcels are only removed from this list; their orders stay in Wholesale." : ""
              }`
            : "This removes the parcel from Shipments. The wholesale order stays in Wholesale and can be booked again there. Nothing is cancelled at Steadfast (use Cancel for that)."
        }
      />
    </div>
  );
}
