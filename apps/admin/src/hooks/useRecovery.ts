import {
  keepPreviousData,
  useMutation,
  useQuery,
  useQueryClient,
} from "@tanstack/react-query";
import { proxyFetch } from "@/lib/api/proxy-client";

export interface CartSnapshotItem {
  productId: number;
  variantId?: number | null;
  name: string;
  slug: string;
  quantity: number;
  unitPrice: string;
  imageUrl: string | null;
}

/** Stages a shopper can be abandoned at, most-advanced last. */
export const ABANDONMENT_STAGES = [
  { value: "cart", label: "Cart abandonment" },
  { value: "checkout", label: "Checkout abandonment" },
  { value: "otp", label: "OTP abandonment" },
] as const;

export const STAGE_LABELS: Record<string, string> = {
  cart: "Cart abandonment",
  checkout: "Checkout abandonment",
  otp: "OTP abandonment",
  payment: "Payment abandonment",
};

export interface IncompleteOrder {
  id: number;
  customerId: number | null;
  /** Typed at checkout — for a guest this is the only name there is. */
  name: string | null;
  phone: string | null;
  email: string | null;
  /** Partial shipping address typed before abandoning; pre-fills Create order. */
  address: Record<string, string | undefined> | null;
  cart: CartSnapshotItem[];
  subtotal: string;
  stage: string;
  recovered: boolean;
  /** Set once binned. Null for a live cart. */
  deletedAt?: string | null;
  /** Days left before the nightly purge removes it for good. */
  daysRemaining?: number | null;
  recoveredOrderId: number | null;
  /** Staff gave up on this cart. Canceled iff this is non-null. */
  canceledAt: string | null;
  cancelReason: string | null;
  recoveryAttempts: number;
  /** Staff member chasing this cart. */
  assignedAdminId: number | null;
  assignedAdminName?: string | null;
  /** Where the cart came from — which ad brought this shopper in. */
  utmSource: string | null;
  utmCampaign: string | null;
  /** Null on carts captured before IPs were recorded. */
  ipAddress: string | null;
  ipBlocked?: boolean;
  lastSeenAt: string;
  createdAt: string;
  /** Cached courier-fraud verdict for `phone`. Null means never checked —
   *  NOT that the number is safe. The list never triggers a lookup; that is
   *  what the row's Check risk button is for. */
  riskLevel: "LOW" | "MEDIUM" | "HIGH" | "UNKNOWN" | null;
  /** 0..1, or null when the cached check found no courier history. */
  riskSuccessRate: number | null;
  riskCheckedAt: string | null;
}

export interface RecoveryRate {
  total: number;
  recovered: number;
  ratePercent: number;
  recoveredValue: string;
}

export interface RecoverySettings {
  enabled: boolean;
  delayHours: number;
  maxAttempts: number;
  quietHoursStart: number;
  quietHoursEnd: number;
  /** Editable wording for the recovery email. The rest of that mail is
   *  generated from real data. */
  emailSubject: string;
  emailHeading: string;
  emailMessage: string;
  emailCtaLabel: string;
  emailWhatsappLabel: string;
}

export type RecoveryOutcome = "open" | "recovered" | "cancelled" | "all";

export interface RecoveryFilters {
  /** Omitted = the API's default, which is "open". */
  outcome?: RecoveryOutcome;
  recovered?: boolean;
  /** "cart" | "checkout" | "otp" | "payment" */
  stage?: string;
  q?: string;
  from?: string;
  to?: string;
  /** Staff id as a string, or "none" for unassigned carts. */
  assignedAdminId?: string;
  page?: number;
  pageSize?: number;
  /** Comma-separated ids, export only. */
  ids?: string;
}

// Mirrors CheckoutAddressDto, in the storefront checkout's field order.
// `division` is gone: the backend derives it from `district` (every BD
// district belongs to exactly one), and asking staff for it here made the
// recovery form ask for something the checkout page never collected.
export interface CreateOrderInput {
  recipientName: string;
  phone: string;
  addressLine: string;
  district: string;
  area: string;
  landmark?: string;
  alternativePhone?: string;
  email?: string;
  /** The cart as confirmed on screen, possibly edited. */
  items: {
    productId: number;
    variantId?: number;
    quantity: number;
    unitPrice: number;
  }[];
  /** Delivery the customer pays; 0 = free. Part of the total in their SMS. */
  shippingAmount: number;
}

interface Paginated<T> {
  items: T[];
  total: number;
  page: number;
  pageSize: number;
}

const LIST_KEY = ["net-profit-recovery"];
const RATE_KEY = ["net-profit-recovery-rate"];
const SETTINGS_KEY = ["net-profit-recovery-settings"];

function toQueryString(filters: RecoveryFilters): string {
  const params = new URLSearchParams();
  for (const [k, v] of Object.entries(filters)) {
    if (v !== undefined && v !== "") params.set(k, String(v));
  }
  const s = params.toString();
  return s ? `?${s}` : "";
}

export function useIncompleteOrders(filters: RecoveryFilters = {}) {
  return useQuery({
    queryKey: [...LIST_KEY, filters],
    queryFn: () =>
      proxyFetch<Paginated<IncompleteOrder>>(
        `/admin/net-profit/recovery${toQueryString(filters)}`,
      ),
    // Paging changes the key, and without this the table empties to a spinner
    // on every page change instead of swapping rows underneath.
    placeholderData: keepPreviousData,
  });
}

export function useRecoveryRate() {
  return useQuery({
    queryKey: RATE_KEY,
    queryFn: () => proxyFetch<RecoveryRate>("/admin/net-profit/recovery/rate"),
  });
}

export function useSendRecovery() {
  const qc = useQueryClient();
  return useMutation({
    mutationFn: (id: number) =>
      proxyFetch(`/admin/net-profit/recovery/${id}/send`, { method: "POST" }),
    onSuccess: () => qc.invalidateQueries({ queryKey: LIST_KEY }),
  });
}

/**
 * Bin a cart. Soft — it leaves every working list at once and is restorable
 * for 30 days, after which the nightly purge removes it. This replaced the
 * old cancel action; a reason is optional and editable afterwards from the
 * trash tab.
 */
export function useDeleteIncompleteOrder() {
  const qc = useQueryClient();
  return useMutation({
    mutationFn: ({ id, reason }: { id: number; reason?: string }) =>
      proxyFetch<IncompleteOrder>(
        `/admin/net-profit/recovery/${id}${reason ? `?reason=${encodeURIComponent(reason)}` : ""}`,
        { method: "DELETE" },
      ),
    onSuccess: () => {
      qc.invalidateQueries({ queryKey: LIST_KEY });
      qc.invalidateQueries({ queryKey: RATE_KEY });
      qc.invalidateQueries({ queryKey: TRASH_KEY });
    },
  });
}

const TRASH_KEY = ["recovery-trash"];

export function useDeletedCarts(page: number, pageSize: number, q: string) {
  return useQuery({
    queryKey: [...TRASH_KEY, page, pageSize, q],
    queryFn: () => {
      const params = new URLSearchParams({
        page: String(page),
        pageSize: String(pageSize),
      });
      if (q.trim()) params.set("q", q.trim());
      return proxyFetch<{ items: IncompleteOrder[]; total: number }>(
        `/admin/net-profit/recovery/trash?${params}`,
      );
    },
  });
}

export function useRestoreIncompleteOrder() {
  const qc = useQueryClient();
  return useMutation({
    mutationFn: (id: number) =>
      proxyFetch<IncompleteOrder>(`/admin/net-profit/recovery/${id}/restore`, {
        method: "POST",
      }),
    onSuccess: () => {
      qc.invalidateQueries({ queryKey: LIST_KEY });
      qc.invalidateQueries({ queryKey: RATE_KEY });
      qc.invalidateQueries({ queryKey: TRASH_KEY });
    },
  });
}

/**
 * Inline edit of the reason cell. Blank clears it.
 *
 * Writing a reason closes an open cart server-side, so the sidebar badge and
 * the bell are invalidated too — they poll their own counts, and without this
 * the number would sit there for up to a minute still counting a cart the
 * admin had just dealt with.
 */
export function useUpdateCartReason() {
  const qc = useQueryClient();
  return useMutation({
    mutationFn: ({ id, reason }: { id: number; reason: string }) =>
      proxyFetch<IncompleteOrder>(`/admin/net-profit/recovery/${id}/reason`, {
        method: "PATCH",
        body: JSON.stringify({ reason }),
      }),
    onSuccess: () => {
      qc.invalidateQueries({ queryKey: TRASH_KEY });
      qc.invalidateQueries({ queryKey: LIST_KEY });
      qc.invalidateQueries({ queryKey: RATE_KEY });
      qc.invalidateQueries({ queryKey: ["abandonment-alert"] });
      qc.invalidateQueries({ queryKey: ["abandonment-notifications"] });
    },
  });
}

/** Active staff a cart can be assigned to. */
export function useRecoveryStaff() {
  return useQuery({
    queryKey: ["recovery-assignable-staff"],
    queryFn: () => proxyFetch<{ id: number; name: string }[]>("/admin/net-profit/recovery/assignable-staff"),
    staleTime: 5 * 60_000,
  });
}

export function useAssignRecovery() {
  const qc = useQueryClient();
  return useMutation({
    mutationFn: ({ id, assignedAdminId }: { id: number; assignedAdminId: number | null }) =>
      proxyFetch(`/admin/net-profit/recovery/${id}/assign`, {
        method: "PATCH",
        body: JSON.stringify({ assignedAdminId }),
      }),
    onSuccess: () => qc.invalidateQueries({ queryKey: LIST_KEY }),
  });
}

export function useClearAllIncomplete() {
  const qc = useQueryClient();
  return useMutation({
    mutationFn: (recovered?: boolean) =>
      proxyFetch<{ count: number }>(
        `/admin/net-profit/recovery/clear${recovered !== undefined ? `?recovered=${recovered}` : ""}`,
        {
          method: "POST",
        },
      ),
    onSuccess: () => {
      qc.invalidateQueries({ queryKey: LIST_KEY });
      qc.invalidateQueries({ queryKey: RATE_KEY });
    },
  });
}

export function useCancelIncompleteOrder() {
  const qc = useQueryClient();
  return useMutation({
    mutationFn: ({ id, reason }: { id: number; reason: string }) =>
      proxyFetch<IncompleteOrder>(`/admin/net-profit/recovery/${id}/cancel`, {
        method: "POST",
        body: JSON.stringify({ reason }),
      }),
    onSuccess: () => {
      qc.invalidateQueries({ queryKey: LIST_KEY });
    },
  });
}

export function useBlockRecoveryIp() {
  const qc = useQueryClient();
  return useMutation({
    mutationFn: (id: number) =>
      proxyFetch<void>(`/admin/net-profit/recovery/${id}/block-ip`, {
        method: "POST",
      }),
    onSuccess: () => {
      qc.invalidateQueries({ queryKey: LIST_KEY });
    },
  });
}

export function useCreateOrderFromIncomplete() {
  const qc = useQueryClient();
  return useMutation({
    mutationFn: ({ id, ...input }: CreateOrderInput & { id: number }) =>
      proxyFetch<{ orderId: number; orderNumber: string }>(
        `/admin/net-profit/recovery/${id}/create-order`,
        {
          method: "POST",
          body: JSON.stringify(input),
        },
      ),
    onSuccess: () => {
      qc.invalidateQueries({ queryKey: LIST_KEY });
      qc.invalidateQueries({ queryKey: RATE_KEY });
    },
  });
}

export function useImportRecoveryCsv() {
  const qc = useQueryClient();
  return useMutation({
    mutationFn: async (file: File) => {
      const form = new FormData();
      form.append("file", file);
      const res = await fetch("/api/backend/admin/net-profit/recovery/import", {
        method: "POST",
        body: form,
      });
      const body = await res.json();
      if (!body.success)
        throw new Error(body.error?.message ?? "Import failed");
      return body.data as { imported: number; skipped: number };
    },
    onSuccess: () => qc.invalidateQueries({ queryKey: LIST_KEY }),
  });
}

/**
 * `ids` = the rows currently ticked on screen. Passing them narrows the
 * export to exactly those; passing none exports everything the filters match.
 * Paging is dropped — an export is the whole set, not the page you are on.
 */
export function recoveryExportUrl(
  filters: RecoveryFilters = {},
  ids: number[] = [],
): string {
  const { page: _page, pageSize: _pageSize, ...rest } = filters;
  const query = toQueryString({
    ...rest,
    ids: ids.length > 0 ? ids.join(",") : undefined,
  });
  return `/api/backend/admin/net-profit/recovery/export${query}`;
}

export function useRecoverySettings() {
  return useQuery({
    queryKey: SETTINGS_KEY,
    queryFn: () =>
      proxyFetch<RecoverySettings>("/admin/net-profit/recovery/settings"),
  });
}

export function useUpdateRecoverySettings() {
  const qc = useQueryClient();
  return useMutation({
    mutationFn: (input: Partial<RecoverySettings>) =>
      proxyFetch<RecoverySettings>("/admin/net-profit/recovery/settings", {
        method: "PUT",
        body: JSON.stringify(input),
      }),
    onSuccess: () => qc.invalidateQueries({ queryKey: SETTINGS_KEY }),
  });
}

export interface RecoveryEmailCopy {
  subject: string;
  heading: string;
  message: string;
  ctaLabel: string;
  whatsappLabel: string;
}

/**
 * What one send may change.
 *
 * `couponCode` is separate from RecoveryEmailCopy because it is never saved:
 * the copy fields have defaults in Recovery > Settings, a coupon is chosen per
 * chase and must not leak into everyone else's template.
 */
export type RecoveryEmailOverride = Partial<RecoveryEmailCopy> & {
  couponCode?: string;
};

export interface RecoveryEmailPreview {
  subject: string;
  html: string;
  text: string;
  to: string | null;
  name: string | null;
  /** What was actually used — saved defaults merged with any override. Seeds
   *  the editor so staff start from the real copy, not a blank box. */
  copy: RecoveryEmailCopy;
}

/** The exact email that will be sent. Preview and send share one renderer on
 *  the server, so what staff approve here is what the customer receives. */
export function useRecoveryEmailPreview(
  id: number | null,
  override?: RecoveryEmailOverride,
) {
  return useQuery({
    queryKey: ["recovery-email-preview", id, override],
    enabled: id !== null,
    // Keeps the last render on screen while a re-render is in flight, so the
    // preview does not blank out on every keystroke.
    placeholderData: (prev) => prev,
    queryFn: () =>
      proxyFetch<RecoveryEmailPreview>(`/admin/net-profit/recovery/${id}/email-preview`, {
        method: "POST",
        body: JSON.stringify(override ?? {}),
      }),
  });
}

export function useSendRecoveryEmail() {
  const qc = useQueryClient();
  return useMutation({
    mutationFn: ({ id, ...override }: { id: number } & RecoveryEmailOverride) =>
      proxyFetch<{ sent: boolean; error?: string }>(
        `/admin/net-profit/recovery/${id}/send-email`,
        { method: "POST", body: JSON.stringify(override) },
      ),
    // The attempt counter on the row moves, so the funnel has to refetch.
    onSuccess: () => qc.invalidateQueries({ queryKey: ["recovery"] }),
  });
}
