import { QRCodeSVG } from "qrcode.react";
import { orderTaxView } from "@/lib/order-tax";
import type { AdminOrder } from "@/hooks/useOrders";
import {
  useInvoiceSettings,
  type InvoiceDateFormat,
} from "@/hooks/useInvoiceSettings";
import { useInvoiceTemplateSettings } from "@/hooks/useInvoiceTemplateSettings";
import { HALF_WIDTH_MAX_LINES } from "@/components/orders/InvoiceSheet";
import {
  buildInvoiceMergeTags,
  renderInvoiceTemplate,
} from "@/lib/invoice-template";

// Brand greens from the confirmed invoice design. A customer-facing document
// reflects the store's brand, not the admin dashboard's own accent color.
const GREEN = "#0E5A2C";
const GREEN_TINT = "#EAF5EE";
const RED = "#C62828";
const INK = "#111";

const COURIER_DISPLAY_NAME: Record<string, string> = {
  STEADFAST: "SteadFast Courier",
  PATHAO: "Pathao Courier",
  REDX: "RedX",
};

const PAYMENT_PROVIDER_DISPLAY_NAME: Record<string, string> = {
  COD: "COD",
  BKASH: "bKash",
  NAGAD: "Nagad",
  ROCKET: "Rocket",
  UPAY: "Upay",
  SSLCOMMERZ: "SSLCommerz",
  BANK_TRANSFER: "Bank Transfer",
  CASH: "Cash",
  CARD: "Card",
};

const PAYMENT_STATUS_STYLE: Record<string, string> = {
  PENDING: "bg-[#fdf3d9] text-[#a9740a]",
  AUTHORIZED: "bg-[#e6f4ff] text-[#1a5fa8]",
  CAPTURED: "bg-[#1f703c] text-white",
  FAILED: "bg-[#fbe7e7] text-[#c53030]",
  REFUNDED: "bg-[#eef0f3] text-[#4a5568]",
  PARTIALLY_REFUNDED: "bg-[#eef0f3] text-[#4a5568]",
  CANCELED: "bg-[#eef0f3] text-[#4a5568]",
};

const PAYMENT_STATUS_DISPLAY_NAME: Record<string, string> = {
  PENDING: "PENDING",
  AUTHORIZED: "AUTHORIZED",
  CAPTURED: "PAID",
  FAILED: "FAILED",
  REFUNDED: "REFUNDED",
  PARTIALLY_REFUNDED: "PARTIALLY REFUNDED",
  CANCELED: "CANCELLED",
};

// Gateway wordmark badges — factual "here's which payment method was used"
// labeling (same convention as card-network logos on any e-commerce
// invoice), not a certification/endorsement claim.
const PAYMENT_PROVIDER_BADGE_STYLE: Record<string, string> = {
  BKASH: "bg-[#E2136E] text-white",
  NAGAD: "bg-[#EC1D25] text-white",
  ROCKET: "bg-[#8C3494] text-white",
  UPAY: "bg-[#00A99D] text-white",
  SSLCOMMERZ: "bg-[#1F3B70] text-white",
  BANK_TRANSFER: "bg-[#4a5568] text-white",
};

function formatInvoiceDate(
  value: string | Date,
  format: InvoiceDateFormat,
): string {
  const date = new Date(value);
  const d = date.getDate().toString().padStart(2, "0");
  const m = (date.getMonth() + 1).toString().padStart(2, "0");
  const y = date.getFullYear();
  if (format === "DMY") return `${d}/${m}/${y}`;
  if (format === "YMD") return `${y}-${m}-${d}`;
  return date.toLocaleDateString("en-US", {
    month: "short",
    day: "numeric",
    year: "numeric",
  });
}

const LANGUAGE_FONT_STACK: Record<string, string> = {
  arabic: "'Noto Naskh Arabic', Arial, sans-serif",
  bengali: "Lato, 'Hind Siliguri', 'Noto Sans Bengali', Arial, sans-serif",
  chinese: "'Noto Sans SC', Arial, sans-serif",
  default: "Lato, 'Hind Siliguri', 'Noto Sans Bengali', Arial, sans-serif",
};

const warningIcon = (
  <svg
    viewBox="0 0 24 24"
    width={13}
    height={13}
    fill="none"
    stroke="currentColor"
    strokeWidth={2}
    strokeLinecap="round"
    strokeLinejoin="round"
    className="flex-none"
  >
    <path d="M12 3 2 20h20L12 3Z" />
    <path d="M12 10v4M12 17v.01" />
  </svg>
);

/** 3640.00 -> "3,640"; paisa are shown only when there are any. */
function amount(value: string | number): string {
  const n = Number(value);
  return n.toLocaleString("en-US", {
    minimumFractionDigits: Number.isInteger(n) ? 0 : 2,
    maximumFractionDigits: 2,
  });
}

function Row({
  label,
  children,
  color = INK,
}: {
  label: string;
  children: React.ReactNode;
  color?: string;
}) {
  return (
    <div className="flex items-center justify-between gap-3">
      <span>{label}</span>
      <span className="font-bold whitespace-nowrap" style={{ color }}>
        {children}
      </span>
    </div>
  );
}

// Shared by the single-order print page (print/orders/[id]/invoice) and the
// bulk print page (print/orders/bulk-invoice) — same invoice layout either
// way. Page width, pairing and page breaks belong to InvoiceSheet;
// this only fills the width it is given, always at the same font sizes.
// Company info, date
// format, invoice prefix, and the confirmed-order gate all come from
// Settings > Invoice Settings (useInvoiceSettings) so every invoice,
// wherever it's printed from, reflects the same site-wide configuration.
// Renders the site-wide custom template from Settings > Invoice Template
// when one is configured and enabled; otherwise falls back to this
// built-in layout (the confirmed A4 landscape Amader design).
export function InvoiceDocument({ order }: { order: AdminOrder }) {
  const { data: settings } = useInvoiceSettings();
  const { data: templateSettings } = useInvoiceTemplateSettings();
  const shipping = order.addresses.find(
    (a) => (a.type as unknown as string) === "SHIPPING",
  );
  const billing =
    order.addresses.find((a) => (a.type as unknown as string) === "BILLING") ??
    shipping;
  const latestPayment = order.payments[order.payments.length - 1];

  if (
    settings?.disableUntilConfirmed &&
    (order.status as unknown as string) === "PENDING"
  ) {
    return (
      <div className="mx-auto max-w-3xl p-10 text-center text-sm text-black print:p-0">
        <p className="text-base font-semibold">Invoice not available</p>
        <p className="text-muted">
          Order {order.orderNumber} hasn&apos;t been confirmed yet.
        </p>
      </div>
    );
  }

  if (templateSettings?.enabled && templateSettings.template) {
    const tags = buildInvoiceMergeTags(order, settings);
    const html = renderInvoiceTemplate(templateSettings.template, tags);

    return (
      <div className="print:m-0" dangerouslySetInnerHTML={{ __html: html }} />
    );
  }

  const companyName = settings?.companyName || "Amader";
  const dateFormat = settings?.dateFormat ?? "MDY";
  const companyAddress = [
    settings?.companyAddress,
    settings?.companyCity,
    settings?.companyState,
    settings?.companyCountry,
  ]
    .filter(Boolean)
    .join(", ");
  const languageSupport = settings?.languageSupport ?? "default";
  const fontFamily =
    settings?.customFontEnabled && settings.customFontFamily
      ? `'${settings.customFontFamily}', `
      : "";
  const bodyFontStack = fontFamily + LANGUAGE_FONT_STACK[languageSupport];

  // order.totalAmount is correctly floored at 0 server-side when a discount
  // exceeds everything else (e.g. an over-generous manual discount) — but
  // showing the raw discount next to that floored total makes the printed
  // rows fail to add up. Cap the displayed discount at what's actually being
  // deducted so the breakdown always reconciles with the Grand Total shown.
  const {
    displayDiscount,
    ratePercent: taxRatePercent,
    included: taxIncluded,
  } = orderTaxView(order);

  const shipment = order.shipment;
  const courierName = shipment
    ? (COURIER_DISPLAY_NAME[shipment.provider as unknown as string] ??
      String(shipment.provider))
    : null;
  const paymentProvider = latestPayment ? String(latestPayment.provider) : null;
  const paymentStatus = latestPayment ? String(latestPayment.status) : null;
  const isCod = paymentProvider === "COD";

  // Paid = sum of actually-captured payments (net of refunds); due = whatever
  // of the grand total that leaves outstanding. For the common COD case
  // nothing is captured until the courier remits, so paid is 0 and due is
  // the full total — matching the reference invoice's "pay the delivery
  // person the due amount" framing.
  const paidAmount = order.payments.reduce((sum, p) => {
    if ((p.status as unknown as string) !== "CAPTURED") return sum;
    return sum + Number(p.amount) - Number(p.refundedAmount ?? 0);
  }, 0);
  const dueAmount = Math.max(0, Number(order.totalAmount) - paidAmount);

  const footer = [
    { label: "NEED HELP?", value: settings?.companyPhone },
    { label: "WEBSITE", value: settings?.companyWebsite },
    { label: "LIKE OUR PAGE", value: settings?.companyFacebook },
    {
      label: settings?.trustBadgeTitle,
      value: settings?.trustBadgeSubtitle,
    },
  ].filter((t) => t.label && t.value);
  // Long orders run in two columns (left half, then right half) with tighter
  // rows, SKU beside the name. Same font size, only less air.
  const compact = order.items.length > HALF_WIDTH_MAX_LINES;
  const cellY = compact ? "py-px leading-[1.35]" : "py-1.5";
  const money = (v: string | number) => `${order.currency} ${amount(v)}`;
  const parcelRows = shipment
    ? [
        { label: "Consignment ID", value: shipment.consignmentId },
        { label: "Tracking Code", value: shipment.trackingCode },
      ].filter((r) => r.value)
    : [];
  if (shipment && parcelRows.length === 0)
    parcelRows.push({ label: "Parcel ID", value: order.orderNumber });
  const statusLabel = paymentStatus
    ? (PAYMENT_STATUS_DISPLAY_NAME[paymentStatus] ?? paymentStatus)
    : null;

  return (
    <div
      dir={languageSupport === "arabic" ? "rtl" : "ltr"}
      style={{ fontFamily: bodyFontStack }}
      className={`text-[11px] leading-[1.45] text-[#555] ${compact ? "invoice-columns" : ""}`}
    >
      {settings?.customFontEnabled && settings.customFontFamily && (
        <style>{`@import url('https://fonts.googleapis.com/css2?family=${encodeURIComponent(settings.customFontFamily)}&display=swap');`}</style>
      )}

      <div
        className="flex items-center justify-between gap-4 border-b-2 pb-2"
        style={{ borderColor: GREEN }}
      >
        {settings?.companyLogoUrl ? (
          // eslint-disable-next-line @next/next/no-img-element
          <img
            src={settings.companyLogoUrl}
            alt={companyName}
            className="h-[42px] object-contain"
          />
        ) : (
          <div className="text-[22px] font-bold" style={{ color: GREEN }}>
            {companyName}
          </div>
        )}
        <div className="text-end">
          <div className="text-[26px] leading-none font-bold text-[#111]">
            INVOICE
          </div>
          <div className="mt-1.5 whitespace-nowrap">
            {settings?.invoicePrefix}
            {order.orderNumber} &nbsp;|&nbsp;{" "}
            {formatInvoiceDate(order.createdAt, dateFormat)}
          </div>
        </div>
      </div>

      <div className="invoice-keep mt-2.5 flex justify-between gap-6">
        <div className="min-w-0 flex-1">
          <p className="m-0 font-bold" style={{ color: GREEN }}>
            INVOICE TO
          </p>
          <p className="m-0 text-[13px] font-bold text-[#111]">
            {billing?.recipientName}
          </p>
          <p className="m-0 break-words">{billing?.addressLine}</p>
          <p className="m-0">
            {[
              billing?.area,
              billing?.district,
              billing?.division,
              billing?.postCode,
            ]
              .filter(Boolean)
              .join(", ")}
          </p>
          {billing?.phone && (
            <p className="m-0">
              Phone:{" "}
              <span className="font-bold text-[#111]">{billing.phone}</span>
            </p>
          )}
        </div>
        <div className="min-w-0 flex-1 text-end">
          <p className="m-0 font-bold" style={{ color: GREEN }}>
            PAY TO
          </p>
          <p className="m-0 text-[13px] font-bold text-[#111]">{companyName}</p>
          {companyAddress && <p className="m-0">{companyAddress}</p>}
          {settings?.companyEmail && (
            <p className="m-0 break-words">{settings.companyEmail}</p>
          )}
          {settings?.companyPhone && (
            <p className="m-0 font-bold text-[#111]">{settings.companyPhone}</p>
          )}
          {settings?.companyTaxId && (
            <p className="m-0">Tax ID: {settings.companyTaxId}</p>
          )}
        </div>
      </div>

      {shipment && courierName && (
        <div
          className="invoice-keep mt-2.5 rounded-[4px] border border-l-[6px] px-3 py-1.5"
          style={{
            borderColor: "#CFE3D6",
            borderLeftColor: GREEN,
            backgroundColor: GREEN_TINT,
          }}
        >
          <p
            className="m-0 border-b border-[#CFE3D6] pb-1 font-bold uppercase"
            style={{ color: GREEN }}
          >
            For {courierName}
          </p>
          <div className="mt-1.5 flex items-center justify-between gap-3">
            <div className="min-w-0 flex-1 text-[12.5px] font-bold text-[#111]">
              {parcelRows.map((r) => (
                <p key={r.label} className="m-0">
                  <span style={{ color: GREEN }}>{r.label}:</span>{" "}
                  {/* Wraps as one piece: a code split mid-word is misread. */}
                  <span className="inline-block">{r.value}</span>
                </p>
              ))}
            </div>
            {shipment.trackingCode && (
              <QRCodeSVG
                value={shipment.trackingCode}
                size={60}
                bgColor="transparent"
                className="flex-none"
              />
            )}
            <div className="flex-1 text-end">
              {isCod &&
                shipment.codAmount &&
                Number(shipment.codAmount) > 0 && (
                  <>
                    <p className="m-0 font-bold">COD AMOUNT</p>
                    <p
                      className="m-0 text-[17px] leading-tight font-bold whitespace-nowrap"
                      style={{ color: GREEN }}
                    >
                      {money(shipment.codAmount)}
                    </p>
                  </>
                )}
              {statusLabel && (
                <p className="m-0 font-bold text-[#a9740a]">
                  Payment: {statusLabel}
                </p>
              )}
            </div>
          </div>
        </div>
      )}

      <table className="mt-2.5 w-full border-collapse text-[#111]">
        <thead>
          <tr style={{ backgroundColor: GREEN_TINT, color: GREEN }}>
            <th className="w-[26px]" />
            <th className="py-1 pr-2 text-start">Item / Product</th>
            <th
              className={`${compact ? "w-[46px]" : "w-[58px]"} px-1 py-1 text-center`}
            >
              Price
            </th>
            <th
              className={`${compact ? "w-[28px]" : "w-[36px]"} px-1 py-1 text-center`}
            >
              Qty
            </th>
            <th
              className={`${compact ? "w-[46px]" : "w-[54px]"} px-1 py-1 text-center`}
            >
              Weight
            </th>
            <th
              className={`${compact ? "w-[54px]" : "w-[64px]"} px-2 py-1 text-end`}
            >
              Total
            </th>
          </tr>
        </thead>
        <tbody>
          {order.items.map((item, i) => (
            <tr
              key={item.id}
              className="border-b border-[#E3EBE6]"
              style={i % 2 ? { backgroundColor: "#F4FAF6" } : undefined}
            >
              <td
                className={`pl-1 align-top font-bold ${compact ? cellY : "py-1"}`}
              >
                {String(i + 1).padStart(2, "0")}.
              </td>
              <td className={`pr-2 break-words ${compact ? cellY : "py-1"}`}>
                {item.name}
                {item.sku && (
                  <span className={`text-[#555] ${compact ? "" : "block"}`}>
                    {compact && " "}({item.sku})
                  </span>
                )}
              </td>
              <td
                className={`px-1 text-center font-bold whitespace-nowrap ${cellY}`}
              >
                {amount(item.unitPrice)}
              </td>
              <td className={`px-1 text-center font-bold ${cellY}`}>
                {item.quantity}
              </td>
              <td
                className={`px-1 text-center font-bold whitespace-nowrap ${cellY}`}
              >
                {/* Whole line, not one unit. Rounded to grams: 0.1 × 3. */}
                {item.weight
                  ? `${Number((Number(item.weight) * item.quantity).toFixed(3))}kg`
                  : "—"}
              </td>
              <td
                className={`px-2 text-end font-bold whitespace-nowrap ${cellY}`}
              >
                {amount(Number(item.unitPrice) * item.quantity)}
              </td>
            </tr>
          ))}
        </tbody>
      </table>

      <div className="invoice-keep relative mt-2.5 flex items-start justify-between gap-4">
        {(order.status as unknown as string) === "CANCELED" && (
          // Rubber-stamp look. Anchored to this row, not the whole invoice,
          // so it stays on the totals however many items come before it.
          <div
            className="pointer-events-none absolute z-10 -translate-x-1/2 -translate-y-1/2 -rotate-[18deg] select-none"
            style={{ top: "62%", left: "62%" }}
          >
            <div
              className="rounded-md border-[3px] px-4 py-1"
              style={{
                borderColor: RED,
                boxShadow: `0 0 0 2px #fff, 0 0 0 3px ${RED}`,
              }}
            >
              <span
                className="block text-[20px] font-extrabold tracking-[0.1em] uppercase"
                style={{ color: RED }}
              >
                Cancelled
              </span>
            </div>
          </div>
        )}
        <div className="min-w-0 flex-1 rounded-[5px] border border-[#CFE3D6]">
          <p
            className="m-0 rounded-t-[4px] px-3 py-1.5 font-bold"
            style={{ color: GREEN, backgroundColor: GREEN_TINT }}
          >
            PAYMENT INFORMATION
          </p>
          <div className="flex flex-col gap-1 px-3 py-1.5">
            <Row label="Payment Method">
              {paymentProvider && !isCod ? (
                <span
                  className={`rounded-sm px-2 py-0.5 text-[10px] ${PAYMENT_PROVIDER_BADGE_STYLE[paymentProvider] ?? "bg-[#4a5568] text-white"}`}
                >
                  {PAYMENT_PROVIDER_DISPLAY_NAME[paymentProvider] ??
                    paymentProvider}
                </span>
              ) : paymentProvider ? (
                PAYMENT_PROVIDER_DISPLAY_NAME[paymentProvider]
              ) : (
                "—"
              )}
            </Row>
            <Row label="Payment Status">
              {paymentStatus ? (
                <span
                  className={`rounded-full px-2.5 py-0.5 text-[10px] ${PAYMENT_STATUS_STYLE[paymentStatus] ?? "bg-[#eef0f3] text-[#4a5568]"}`}
                >
                  {statusLabel}
                </span>
              ) : (
                "—"
              )}
            </Row>
            <Row label="Paid Amount" color={paidAmount > 0 ? GREEN : INK}>
              {money(paidAmount)}
            </Row>
            <div
              className="flex justify-between border-t border-[#E3EBE6] pt-1.5 font-bold"
              style={{ color: dueAmount > 0 ? RED : GREEN }}
            >
              <span>Due Amount</span>
              <span className="text-[12.5px]">{money(dueAmount)}</span>
            </div>
          </div>
        </div>

        <div className="flex min-w-[246px] flex-1 flex-col gap-1">
          <Row label="Subtotal">{money(order.subTotal)}</Row>
          {displayDiscount > 0 && (
            <Row
              label={`Discount${order.couponCode ? ` (${order.couponCode})` : ""}`}
              color={RED}
            >
              -{money(displayDiscount)}
            </Row>
          )}
          {Number(order.shippingAmount) > 0 && (
            <Row label="Shipping cost">{money(order.shippingAmount)}</Row>
          )}
          {Number(order.taxAmount) > 0 && (
            <Row
              label={`${taxIncluded ? "VAT included" : "Tax"}${taxRatePercent !== null ? ` (${taxRatePercent}%)` : ""}`}
            >
              {money(order.taxAmount)}
            </Row>
          )}
          {Number(order.codFee) > 0 && (
            <Row label="COD Fee">{money(order.codFee)}</Row>
          )}
          <div
            className="flex items-center justify-between gap-3 border-t border-[#CFE3D6] pt-1.5 font-bold whitespace-nowrap"
            style={{ color: GREEN }}
          >
            <span className="text-[12px]">GRAND TOTAL</span>
            <span className="text-[15px]">{money(order.totalAmount)}</span>
          </div>
          {isCod && dueAmount > 0 && paymentStatus !== "CANCELED" && (
            <div className="mt-1 flex items-center gap-1.5 bg-[#fdf3d9] px-1.5 py-1.5 text-[10.5px] whitespace-nowrap text-[#a9740a]">
              {warningIcon}
              Please pay the delivery person the due amount.
            </div>
          )}
          {!isCod && paidAmount > 0 && dueAmount === 0 && (
            <div
              className="mt-1 px-2 py-1.5 text-[10.5px]"
              style={{ color: GREEN, backgroundColor: GREEN_TINT }}
            >
              Payment completed successfully. Thank you!
            </div>
          )}
        </div>
      </div>

      {settings?.stampEnabled && settings.stampImageUrl && (
        // eslint-disable-next-line @next/next/no-img-element
        <img
          src={settings.stampImageUrl}
          alt="Stamp"
          className="invoice-keep mt-2 h-20 w-20 object-contain opacity-90"
        />
      )}

      {settings?.termsAndConditions && (
        <div className="mt-2.5 rounded-[5px] border border-[#CFE3D6] px-3 py-2">
          <p className="m-0 font-bold text-[#111]">Terms &amp; Conditions:</p>
          <p className="m-0 whitespace-pre-wrap">
            {settings.termsAndConditions}
          </p>
        </div>
      )}

      <div
        className="invoice-keep mt-2.5 rounded-[5px] border-[1.5px] py-1.5 text-center text-[12px] font-bold"
        style={{ borderColor: GREEN, color: GREEN }}
      >
        Thank you for shopping with {companyName}!
      </div>

      {/* Every value comes from Settings > Invoices; a blank one hides its
          column rather than printing a dash. */}
      {footer.length > 0 && (
        <div className="invoice-keep mt-2 flex flex-wrap justify-between gap-x-4 gap-y-1 rounded-[4px] bg-[#F1F4F2] px-3 py-1.5 text-[10px]">
          {footer.map((tile) => (
            <div key={tile.label} className="min-w-0 break-words">
              <p className="m-0 font-bold" style={{ color: GREEN }}>
                {tile.label}
              </p>
              {/* "number | number" prints one per line. */}
              <p className="m-0 whitespace-pre-line">
                {tile.value?.replace(/\s*\|\s*/g, "\n")}
              </p>
            </div>
          ))}
        </div>
      )}
    </div>
  );
}
