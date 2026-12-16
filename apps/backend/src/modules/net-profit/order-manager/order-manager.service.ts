import {
  BadRequestException,
  Injectable,
  NotFoundException,
} from '@nestjs/common';
import {
  CourierProviderName,
  OrderChannel,
  OrderStatus,
  PaymentProvider,
  PaymentStatus,
  Prisma,
  RiskLevel,
  ShipmentStatus,
} from '@amader/db';
import {
  FB_PAID_SOURCES,
  PaginatedResult,
  phoneLookupCandidates,
} from '@amader/shared';
import { PrismaService } from '../../../common/prisma/prisma.service';
import {
  paginationArgs,
  toPaginatedResult,
} from '../../../common/pagination.util';
import { OrdersService } from '../../orders/orders.service';
import { chargeableWeightKg, quoteShippingRule } from '@amader/shared';
import { ShippingRulesService } from '../../shipping-rules/shipping-rules.service';
import { ShipmentsService } from '../../courier/shipments.service';
import { BlockerService } from '../blocker/blocker.service';
import {
  CSV_LINE_PRODUCT_SELECT,
  CSV_LINE_VARIANT_SELECT,
  csvDate,
  csvLineCells,
  csvTime,
  toOrderCsv,
} from './order-csv';
import { OrderManagerQueryDto } from './dto/order-manager-query.dto';
import { BulkOrderActionDto } from './dto/bulk-order-action.dto';
import {
  OrderManagerLineDto,
  OrderManagerCourierAttempt,
  OrderManagerRowDto,
} from './order-manager.mapper';
import {
  reclaimOrderCoupons,
  releaseOrderCoupons,
} from '../../discounts/coupon-redemption';

/**
 * Filter on utm_source the way the Source COLUMN reads it, not the raw string.
 *
 * The column folds fb / FB / facebook.com / m.facebook.com / facebook-anything
 * into "facebook", so a filter that only matched the literal string would show
 * fewer rows than the column it sits above — the filter and the display have to
 * agree or neither can be trusted.
 */
function utmSourceCondition(value: string): Prisma.Sql {
  const v = value.trim().toLowerCase();
  if (v === 'none')
    return Prisma.sql`(o.utm_source IS NULL OR o.utm_source = '')`;
  if (v === 'fbads')
    return Prisma.sql`LOWER(TRIM(o.utm_source)) IN (${Prisma.join(FB_PAID_SOURCES)})`;
  if (v === 'facebook') {
    return Prisma.sql`(
      (LOWER(TRIM(o.utm_source)) = 'fb' OR LOWER(o.utm_source) LIKE '%facebook%')
      AND LOWER(TRIM(o.utm_source)) NOT IN (${Prisma.join(FB_PAID_SOURCES)})
    )`;
  }
  return Prisma.sql`LOWER(TRIM(o.utm_source)) = ${v}`;
}

interface RawOrderManagerRow {
  id: number;
  order_number: string;
  status: OrderStatus;
  is_exchange: boolean;
  channel: OrderChannel;
  cod_amount: Prisma.Decimal | null;
  settled_cod_amount: Prisma.Decimal | null;
  collected_cod_amount: Prisma.Decimal | null;
  shipping_amount: Prisma.Decimal;
  billed_charge: Prisma.Decimal | null;
  sub_total: Prisma.Decimal;
  discount_amount: Prisma.Decimal;
  parcel_weight_kg: Prisma.Decimal | null;
  total_amount: Prisma.Decimal;
  created_at: Date;
  recipient_name: string | null;
  phone: string | null;
  address_line: string | null;
  district: string | null;
  division: string | null;
  post_code: string | null;
  thumbnail_url: string | null;
  payment_provider: PaymentProvider | null;
  payment_status: PaymentStatus | null;
  courier_provider: CourierProviderName | null;
  shipment_id: number | null;
  courier_status: ShipmentStatus | null;
  courier_attempts: OrderManagerCourierAttempt[] | null;
  risk_level: RiskLevel;
  staff_note: string | null;
  utm_source: string | null;
  utm_campaign: string | null;
  utm_medium: string | null;
  utm_content: string | null;
  utm_term: string | null;
  assigned_admin_id: number | null;
  assigned_admin_name: string | null;
  items: OrderManagerLineDto[] | null;
  deleted_at: Date | null;
}

// A raw join (Order ⋈ latest Payment ⋈ latest Shipment ⋈ FraudCheck-by-phone)
// rather than N+1 Prisma queries or an in-memory risk filter after
// pagination — a `WHERE risk = 'HIGH'` filter has to happen *before*
// LIMIT/OFFSET or page 2 silently drops real rows. `order_addresses.phone`
// is stored in any of THREE live formats, confirmed against real data
// (grouped by length) — legacy local (01XXXXXXXXX, 11 chars, ~3000 rows),
// the current compact form (880XXXXXXXXXX, 13 chars, what every checkout
// writes since the @NormalizeBdPhone() rollout), and E.164 as-is
// (+8801XXXXXXXXX, 14 chars, ~50 rows from an earlier import) — while
// `fraud_checks.phone` is always `+8801XXXXXXXXX`. FRAUD_CHECK_JOIN builds
// the right `+88...` form from whichever length oa.phone actually has,
// instead of assuming it's always local (that assumption used to hold but
// broke silently for every order created after the rollout — this join
// returned RiskLevel.UNKNOWN for all of them).
const FRAUD_CHECK_JOIN = Prisma.sql`LEFT JOIN fraud_checks fc ON fc.phone = CASE length(oa.phone) WHEN 11 THEN '+88' || oa.phone WHEN 13 THEN '+' || oa.phone WHEN 14 THEN oa.phone ELSE NULL END`;

@Injectable()
export class OrderManagerService {
  constructor(
    private readonly prisma: PrismaService,
    private readonly orders: OrdersService,
    private readonly shipments: ShipmentsService,
    private readonly blocker: BlockerService,
    private readonly shippingRules: ShippingRulesService,
  ) {}

  // Shared by list() and statusCounts() — every filter except `status`
  // itself, so the counts reflect "how many would show for each status tab
  // given the other active filters" rather than an unfiltered global count.
  private buildConditions(
    query: OrderManagerQueryDto,
    includeStatus: boolean,
    deletedOnly = false,
  ): Prisma.Sql[] {
    const conditions: Prisma.Sql[] = [
      deletedOnly
        ? Prisma.sql`o.deleted_at IS NOT NULL`
        : Prisma.sql`o.deleted_at IS NULL`,
      // Till sales live in the POS Order Manager, not here.
      Prisma.sql`o.channel <> 'POS'::"OrderChannel"`,
    ];
    // Multi-select: each filter matches ANY of its picked values.
    const anyOf = (col: Prisma.Sql, vals?: string[]) => {
      if (vals?.length)
        conditions.push(Prisma.sql`${col}::text IN (${Prisma.join(vals)})`);
    };
    if (includeStatus) anyOf(Prisma.sql`o.status`, query.status);
    if (query.exchange)
      conditions.push(Prisma.sql`o.exchange_of_order_id IS NOT NULL`);
    anyOf(Prisma.sql`p.provider`, query.paymentProvider);
    anyOf(Prisma.sql`s.provider`, query.courierProvider);
    if (query.division)
      conditions.push(Prisma.sql`oa.division = ${query.division}`);
    anyOf(Prisma.sql`o.channel`, query.channel);
    if (query.utmSource?.length)
      conditions.push(
        Prisma.sql`(${Prisma.join(query.utmSource.map(utmSourceCondition), ' OR ')})`,
      );
    anyOf(Prisma.sql`COALESCE(fc.risk_level, 'UNKNOWN'::"RiskLevel")`, query.risk);
    // "none" rather than an empty/absent value for unassigned: absent already
    // means "don't filter at all", so there would otherwise be no way to ask
    // for the pile nobody has picked up -- which is the main thing a manager
    // opens this filter to find.
    if (query.assignedAdminId?.length) {
      const ids = query.assignedAdminId
        .map(Number)
        .filter((id) => Number.isInteger(id));
      const parts = [
        ...(query.assignedAdminId.includes('none')
          ? [Prisma.sql`o.assigned_admin_id IS NULL`]
          : []),
        ...(ids.length
          ? [Prisma.sql`o.assigned_admin_id IN (${Prisma.join(ids)})`]
          : []),
      ];
      if (parts.length)
        conditions.push(Prisma.sql`(${Prisma.join(parts, ' OR ')})`);
    }
    if (query.q) {
      const like = `%${query.q}%`;
      // Searches both stored phone formats (see FRAUD_CHECK_JOIN's comment
      // above) — phoneLookupCandidates falls back to [query.q] unchanged
      // for a non-phone-shaped search term, same as everywhere else.
      const phoneLikes = phoneLookupCandidates(query.q).map((c) => `%${c}%`);
      const phoneOr = Prisma.join(
        phoneLikes.map((p) => Prisma.sql`oa.phone ILIKE ${p}`),
        ' OR ',
      );
      // Also matches what was BOUGHT, not just who bought it: staff search by
      // SKU ("which orders contain FIBER-500?") and by product name at least
      // as often as by order number. EXISTS rather than a join, so an order
      // with three matching lines still returns one row.
      conditions.push(Prisma.sql`(
        o.order_number ILIKE ${like}
        OR ${phoneOr}
        OR oa.recipient_name ILIKE ${like}
        OR EXISTS (
          SELECT 1 FROM order_items oi_s
          WHERE oi_s.order_id = o.id
            AND (oi_s.sku_snapshot ILIKE ${like} OR oi_s.product_name_snapshot ILIKE ${like})
        )
      )`);
    }
    if (query.from)
      conditions.push(Prisma.sql`o.created_at >= ${new Date(query.from)}`);
    if (query.to)
      conditions.push(Prisma.sql`o.created_at <= ${new Date(query.to)}`);
    return conditions;
  }

  /**
   * Counts AND money for the stat cards and the pill tabs, under whatever
   * filters the screen has set.
   *
   * The value is summed in the same GROUP BY rather than by a second query:
   * the joins and the WHERE are already assembled here, and a separate
   * round-trip could disagree with the counts if an order landed between the
   * two. Cancelled orders are excluded from the value — they were never
   * revenue — while still being counted, because the Canceled card counts them.
   */
  async statusCounts(
    query: OrderManagerQueryDto,
  ): Promise<{
    counts: Record<string, number>;
    totalValue: string;
    /** Exchange orders among those counted (any status). */
    exchangeCount: number;
  }> {
    const conditions = this.buildConditions(query, false, false);
    const where =
      conditions.length > 0
        ? Prisma.sql`WHERE ${Prisma.join(conditions, ' AND ')}`
        : Prisma.empty;

    const rows = await this.prisma.client.$queryRaw<
      {
        status: OrderStatus;
        count: bigint;
        value: Prisma.Decimal | null;
        exchange_count?: bigint;
      }[]
    >`
      SELECT o.status, count(*)::bigint AS count, sum(o.total_amount) AS value,
             count(*) FILTER (WHERE o.exchange_of_order_id IS NOT NULL)::bigint AS exchange_count
      FROM orders o
      LEFT JOIN order_addresses oa ON oa.order_id = o.id AND oa.type = 'SHIPPING'
      LEFT JOIN LATERAL (
        SELECT provider FROM payments WHERE order_id = o.id ORDER BY created_at DESC LIMIT 1
      ) p ON true
      LEFT JOIN LATERAL (
        SELECT provider FROM shipments WHERE order_id = o.id ORDER BY created_at DESC LIMIT 1
      ) s ON true
      ${FRAUD_CHECK_JOIN}
      ${where}
      GROUP BY o.status
    `;
    const counts: Record<string, number> = {};
    let totalValue = new Prisma.Decimal(0);
    let exchanges = 0;
    for (const r of rows) {
      counts[r.status] = Number(r.count);
      exchanges += Number(r.exchange_count ?? 0);
      if (r.value && r.status !== 'CANCELED')
        totalValue = totalValue.plus(r.value);
    }
    // String, not number: Decimal through JSON.parse loses money at the
    // scale this shop already trades at.
    // Exchange is a filter, not a status: its count spans every status, so
    // it is kept out of `counts` (screens add those up for the total).
    return {
      counts,
      totalValue: totalValue.toFixed(2),
      exchangeCount: exchanges,
    };
  }

  async list(
    query: OrderManagerQueryDto,
    deletedOnly = false,
  ): Promise<PaginatedResult<OrderManagerRowDto>> {
    const page = query.page ?? 1;
    const pageSize = query.pageSize ?? 20;

    const conditions = this.buildConditions(query, true, deletedOnly);
    const where = Prisma.sql`WHERE ${Prisma.join(conditions, ' AND ')}`;
    const orderBy = deletedOnly
      ? Prisma.sql`o.deleted_at DESC, o.id DESC`
      : Prisma.sql`o.created_at DESC, o.id DESC`;

    // `page` picks this page's order ids first, joining only what the filters
    // need. Products, weight, courier attempts and thumbnail are then read for
    // those orders alone — before, they were worked out for every matching
    // order and all but one page thrown away (~0.8s for 20 rows).
    const rows = await this.prisma.client.$queryRaw<RawOrderManagerRow[]>`
      WITH page AS MATERIALIZED (
        SELECT o.id
        FROM orders o
        LEFT JOIN order_addresses oa ON oa.order_id = o.id AND oa.type = 'SHIPPING'
        LEFT JOIN LATERAL (
          SELECT provider FROM payments WHERE order_id = o.id ORDER BY created_at DESC LIMIT 1
        ) p ON true
        LEFT JOIN LATERAL (
          SELECT provider FROM shipments WHERE order_id = o.id ORDER BY created_at DESC LIMIT 1
        ) s ON true
        ${FRAUD_CHECK_JOIN}
        ${where}
        ORDER BY ${orderBy}
        LIMIT ${pageSize} OFFSET ${(page - 1) * pageSize}
      )
      SELECT o.id, o.order_number, o.status, o.total_amount, o.created_at, o.staff_note,
             o.exchange_of_order_id IS NOT NULL AS is_exchange,
             o.utm_source, o.utm_campaign, o.utm_medium, o.utm_content, o.utm_term, o.deleted_at, o.channel,
             o.assigned_admin_id,
             NULLIF(TRIM(CONCAT(au.first_name, ' ', au.last_name)), '') AS assigned_admin_name,
             -- Fall back to the linked customer when there is no shipping
             -- address. A digital-only order never gets one (nothing to
             -- ship, so checkout skips creating it), which left the Order
             -- Manager showing a blank name and phone for every ebook sale.
             COALESCE(oa.recipient_name, NULLIF(TRIM(CONCAT(c.first_name, ' ', c.last_name)), '')) AS recipient_name,
             COALESCE(oa.phone, c.phone) AS phone,
             oa.address_line, oa.district, oa.division, oa.post_code,
             thumb.url AS thumbnail_url,
             p.provider AS payment_provider,
             p.status AS payment_status,
             s.provider AS courier_provider,
             s.id AS shipment_id,
             s.status AS courier_status,
             -- Two different numbers, deliberately both carried:
             --   cod_amount         what we ASKED the courier to collect
             --   settled_cod_amount what they ACTUALLY collected, once their
             --                      payout lands (SettlementSyncService)
             -- Delivery Collected is the settled figure where we have it,
             -- minus what the customer paid for goods.
             s.cod_amount AS cod_amount,
             s.settled_cod_amount AS settled_cod_amount,
             s.collected_cod_amount AS collected_cod_amount,
             o.shipping_amount AS shipping_amount,
             s.billed_charge AS billed_charge,
             o.sub_total AS sub_total,
             o.discount_amount AS discount_amount,
             -- Billable parcel weight, for pricing the courier's own charge
             -- off the Shipping Rules card. Same weightOverride ->
             -- shippableWeight precedence dispatch uses.
             wt.kg AS parcel_weight_kg,
             ca.attempts AS courier_attempts,
             COALESCE(fc.risk_level, 'UNKNOWN'::"RiskLevel") AS risk_level,
             oi.items AS items
      FROM page
      JOIN orders o ON o.id = page.id
      LEFT JOIN order_addresses oa ON oa.order_id = o.id AND oa.type = 'SHIPPING'
      LEFT JOIN customers c ON c.id = o.customer_id
      LEFT JOIN admin_users au ON au.id = o.assigned_admin_id
      LEFT JOIN LATERAL (
        SELECT provider, status FROM payments WHERE order_id = o.id ORDER BY created_at DESC LIMIT 1
      ) p ON true
      LEFT JOIN LATERAL (
        SELECT id, provider, status, cod_amount, settled_cod_amount, collected_cod_amount, billed_charge
        FROM shipments WHERE order_id = o.id ORDER BY created_at DESC LIMIT 1
      ) s ON true
      -- Grouped once for the page, not per order: per order it rescans the
      -- product tables thousands of times when "All" is picked.
      LEFT JOIN (
        SELECT oi2.order_id, COALESCE(SUM(COALESCE(pv.weight_override, pr.shippable_weight) * oi2.quantity), 0) AS kg
        FROM page pg
        JOIN order_items oi2 ON oi2.order_id = pg.id
        LEFT JOIN product_variants pv ON pv.id = oi2.variant_id
        LEFT JOIN products pr ON pr.id = COALESCE(pv.product_id, oi2.product_id)
        GROUP BY oi2.order_id
      ) wt ON wt.order_id = o.id
      LEFT JOIN LATERAL (
        SELECT json_agg(json_build_object('provider', provider, 'status', status, 'shipmentId', id)) AS attempts
        FROM (
          SELECT DISTINCT ON (provider) provider, status, id
          FROM shipments WHERE order_id = o.id
          ORDER BY provider, created_at DESC
        ) latest
      ) ca ON true
      -- Every line of the order, aggregated here rather than fetched per row
      -- afterwards: the table shows what was actually bought, and an order
      -- with four products must not cost four extra queries per page.
      -- Snapshots, not joins to products: an order shows what was sold, even
      -- after the product is renamed or deleted.
      LEFT JOIN LATERAL (
        SELECT json_agg(
                 json_build_object(
                   'name', product_name_snapshot,
                   'sku', sku_snapshot,
                   'quantity', quantity,
                   'unitPrice', unit_price
                 ) ORDER BY id
               ) AS items
        FROM order_items WHERE order_id = o.id
      ) oi ON true
      LEFT JOIN (
        SELECT DISTINCT ON (oi.order_id) oi.order_id, m.url
        FROM page pg
        JOIN order_items oi ON oi.order_id = pg.id
        JOIN product_media pm ON pm.product_id = oi.product_id AND pm.is_primary = true
        JOIN media m ON m.id = pm.media_id
        ORDER BY oi.order_id, oi.id ASC
      ) thumb ON thumb.order_id = o.id
      ${FRAUD_CHECK_JOIN}
      ORDER BY ${orderBy}
    `;

    const countRows = await this.prisma.client.$queryRaw<{ count: bigint }[]>`
      SELECT count(*)::bigint AS count
      FROM orders o
      LEFT JOIN order_addresses oa ON oa.order_id = o.id AND oa.type = 'SHIPPING'
      LEFT JOIN LATERAL (
        SELECT provider FROM payments WHERE order_id = o.id ORDER BY created_at DESC LIMIT 1
      ) p ON true
      LEFT JOIN LATERAL (
        SELECT provider FROM shipments WHERE order_id = o.id ORDER BY created_at DESC LIMIT 1
      ) s ON true
      ${FRAUD_CHECK_JOIN}
      ${where}
    `;

    // One config read for the whole page — the rate card is the same for
    // every row, and quoting is a pure function once it is in hand.
    const rulesConfig = await this.shippingRules.getConfig();

    const items: OrderManagerRowDto[] = rows.map((r) => ({
      id: r.id,
      orderNumber: r.order_number,
      isExchange: r.is_exchange === true,
      status: r.status,
      totalAmount: r.total_amount.toString(),
      createdAt: r.created_at,
      recipientName: r.recipient_name,
      shippingPhone: r.phone,
      addressLine: r.address_line,
      district: r.district,
      division: r.division,
      postCode: r.post_code,
      thumbnailUrl: r.thumbnail_url,
      // The raw OrderChannel, NOT a display name. The admin already owns the
      // one label table (ORDER_CHANNEL_LABELS in useOrders.ts — "In-store POS",
      // "Telemarketing"), and a second copy here immediately disagreed with it.
      //
      // It used to be the constant 'Web', on the reasoning that every order came
      // through the storefront checkout — no longer true once manual orders,
      // wholesale and recovery could create them, so a manual order marked
      // FACEBOOK still displayed as "Web".
      origin: r.channel,
      // The courier's charge on this order: what Steadfast is collecting as
      // COD, less what the customer is paying for goods.
      //
      // Goods are sub_total MINUS discount, not sub_total — a discount comes
      // off the products, so ignoring it would report the discount as extra
      // delivery charge.
      //
      // null when the order has no shipment yet (nothing has been consigned,
      // so there is no COD figure), which the column renders as a dash rather
      // than a misleading 0.
      //
      // Prefers what the courier ACTUALLY collected over what we asked for.
      // Those differ in practice, and the settled figure is the only one that
      // reflects money that really moved.
      deliveryCollected: (() => {
        // A partly delivered parcel: the customer refused the goods and paid
        // only (part of) the delivery — all of what was collected is that.
        // Until the courier confirms the figure, assume the customer paid the
        // delivery charge they were asked for (shown with "~", not settled).
        if (r.courier_status === 'PARTIALLY_DELIVERED') {
          const got =
            r.settled_cod_amount ?? r.collected_cod_amount ?? r.shipping_amount;
          return got.toString();
        }
        const collected = r.settled_cod_amount ?? r.cod_amount;
        return collected === null
          ? null
          : collected.minus(r.sub_total).plus(r.discount_amount).toString();
      })(),
      // Returned / partly delivered: how much the customer actually paid,
      // so "PAID" is never read as the full order total.
      returnedPaid:
        r.status === 'RETURNED' || r.status === 'PARTIALLY_RETURNED'
          ? ((
              r.settled_cod_amount ??
              r.collected_cod_amount ??
              (r.courier_status === 'PARTIALLY_DELIVERED'
                ? r.shipping_amount
                : new Prisma.Decimal(0))
            )?.toString() ?? null)
          : null,
      // True once the courier's payout has confirmed the figure above, so the
      // column can distinguish "this is what they collected" from "this is
      // what we asked for and nobody has confirmed yet".
      deliverySettled: r.settled_cod_amount !== null,
      /** The returnedPaid figure is an estimate (delivery charge), not yet
       *  confirmed by the courier. */
      returnedPaidEstimated:
        r.courier_status === 'PARTIALLY_DELIVERED' &&
        r.settled_cod_amount === null &&
        r.collected_cod_amount === null,
      // What the COURIER charges US for this parcel, priced off the Shipping
      // Rules rate card. Deliberately not derived from the COD math above:
      // that only ever recovers what the CUSTOMER was charged for delivery,
      // which is 0 on every free-delivery order while the courier still bills
      // us — measured at ৳20/parcel against a real ৳157.
      courierCharge: (() => {
        // What the courier actually billed, once its statement / bill says.
        if (r.billed_charge !== null) return r.billed_charge.toString();
        const quote = quoteShippingRule(rulesConfig, {
          district: r.district,
          weightKg: chargeableWeightKg(
            r.parcel_weight_kg ? r.parcel_weight_kg.toNumber() : 0,
          ),
        });
        return quote ? quote.amount.toString() : null;
      })(),
      codAmount: r.cod_amount?.toString() ?? null,
      settledCodAmount: r.settled_cod_amount?.toString() ?? null,
      paymentProvider: r.payment_provider,
      paymentStatus: r.payment_status,
      courierProvider: r.courier_provider,
      shipmentId: r.shipment_id,
      courierStatus: r.courier_status,
      courierAttempts: r.courier_attempts ?? [],
      riskLevel: r.risk_level,
      staffNote: r.staff_note,
      utmSource: r.utm_source,
      utmCampaign: r.utm_campaign,
      utmMedium: r.utm_medium,
      utmContent: r.utm_content,
      utmTerm: r.utm_term,
      assignedAdminId: r.assigned_admin_id,
      assignedAdminName: r.assigned_admin_name,
      // json_agg returns NULL, not [], for an order with no lines.
      items: (r.items ?? []).map((i) => ({
        ...i,
        unitPrice: String(i.unitPrice),
      })),
      deletedAt: r.deleted_at,
    }));

    return toPaginatedResult(
      items,
      Number(countRows[0]?.count ?? 0),
      page,
      pageSize,
    );
  }

  // Order Manager's "Deleted Orders" tab — same shape/filters as list(),
  // just flipped to the soft-deleted set (see buildConditions' deletedOnly).
  listDeleted(
    query: OrderManagerQueryDto,
  ): Promise<PaginatedResult<OrderManagerRowDto>> {
    return this.list(query, true);
  }

  async restore(orderId: number): Promise<void> {
    const order = await this.prisma.client.order.findUnique({
      where: { id: orderId },
      select: { deletedAt: true, status: true },
    });
    if (!order || order.deletedAt === null)
      throw new NotFoundException('Order not found in Deleted Orders');
    await this.prisma.client.$transaction(async (tx) => {
      await tx.order.update({
        where: { id: orderId },
        data: { deletedAt: null },
      });
      // Back in the books, so its coupon use counts again (unless it is also cancelled).
      if (order.status !== 'CANCELED') await reclaimOrderCoupons(tx, orderId);
    });
  }

  async updateNote(orderId: number, note: string): Promise<void> {
    await this.prisma.client.order.update({
      where: { id: orderId },
      data: { staffNote: note || null },
    });
  }

  async assign(orderId: number, assignedAdminId: number | null): Promise<void> {
    await this.prisma.client.order.update({
      where: { id: orderId },
      data: { assignedAdminId },
    });
  }

  async bulkAction(
    dto: BulkOrderActionDto,
    adminUserId: number,
  ): Promise<{
    succeeded: number[];
    failed: { orderId: number; error: string }[];
    csv?: string;
  }> {
    const succeeded: number[] = [];
    const failed: { orderId: number; error: string }[] = [];

    if (dto.action === 'export') {
      const csv = await this.exportCsv(dto.orderIds);
      return { succeeded: dto.orderIds, failed: [], csv };
    }

    for (const orderId of dto.orderIds) {
      try {
        if (dto.action === 'consign') {
          if (!dto.courierProvider)
            throw new BadRequestException(
              'courierProvider is required for consign',
            );
          await this.shipments.dispatch(
            { orderId, provider: dto.courierProvider },
            adminUserId,
          );
        } else if (dto.action === 'hold') {
          await this.orders.updateStatus(
            orderId,
            { status: 'HOLD', note: 'Held via Order Manager' },
            adminUserId,
          );
        } else if (dto.action === 'block') {
          const order = await this.prisma.client.order.findUnique({
            where: { id: orderId },
            include: { addresses: { where: { type: 'SHIPPING' } } },
          });
          const phone = order?.addresses[0]?.phone;
          if (!phone)
            throw new NotFoundException('Order has no shipping phone to block');
          await this.blocker.create(
            {
              type: 'PHONE',
              value: phone,
              reason: `Blocked from order #${orderId}`,
            },
            adminUserId,
          );
        } else if (dto.action === 'delete') {
          await this.prisma.client.$transaction(async (tx) => {
            await tx.order.update({
              where: { id: orderId },
              data: { deletedAt: new Date() },
            });
            // A deleted order's coupon use is given back, like a cancelled one's.
            await releaseOrderCoupons(tx, orderId);
          });
        } else if (dto.action === 'restore') {
          await this.restore(orderId);
        } else if (dto.action === 'assign') {
          await this.assign(orderId, dto.assignedAdminId ?? null);
        }
        succeeded.push(orderId);
      } catch (err) {
        failed.push({
          orderId,
          error: err instanceof Error ? err.message : String(err),
        });
      }
    }

    return { succeeded, failed };
  }

  /**
   * CSV in the exact shape of the sheet the shop already keeps by hand —
   * columns and their order are fixed by that sheet, not chosen here.
   *
   * ONE ROW PER PRODUCT LINE, with the order-level fields repeated. An order
   * with four products becomes four rows, which is what makes the file
   * pivotable by product and is how the existing sheet is built. It also
   * means the money columns REPEAT: total per order, never a column sum.
   *
   * Quantity and price are expressed BY WEIGHT, matching the sheet: a 500 g
   * pack sold at 790 appears as qty 0.5 at 1580 per kg. Weight comes from the
   * variant, falling back to the product. When neither has one the line falls
   * back to plain units and unit price rather than inventing a conversion.
   */
  private async exportCsv(orderIds: number[]): Promise<string> {
    const orders = await this.prisma.client.order.findMany({
      where: { id: { in: orderIds } },
      include: {
        addresses: { where: { type: 'SHIPPING' } },
        payments: { take: 1, orderBy: { createdAt: 'desc' } },
        shipments: { take: 1, orderBy: { createdAt: 'desc' } },
        assignedAdmin: { select: { firstName: true, lastName: true } },
        items: {
          orderBy: { id: 'asc' },
          include: {
            variant: { select: CSV_LINE_VARIANT_SELECT },
            product: { select: CSV_LINE_PRODUCT_SELECT },
          },
        },
      },
      orderBy: { createdAt: 'desc' },
    });

    const rows: string[][] = [];
    for (const o of orders) {
      const addr = o.addresses[0];
      const payment = o.payments[0];
      const shipment = o.shipments[0];
      const assignee = o.assignedAdmin
        ? (
            String(o.assignedAdmin.firstName ?? '') +
            ' ' +
            String(o.assignedAdmin.lastName ?? '')
          ).trim()
        : '';

      const shared = [
        csvDate(o.createdAt),
        o.orderNumber,
        o.utmSource ?? '',
        o.channel,
        addr?.recipientName ?? '',
        addr?.addressLine ?? '',
        addr?.phone ?? '',
        shipment?.consignmentId ?? '',
      ];
      const tail = [
        o.shippingAmount.toString(),
        o.discountAmount.toString(),
        o.totalAmount.toString(),
        o.status,
        payment?.status ?? '',
        payment?.provider ?? '',
        o.staffNote ?? o.customerNote ?? '',
        assignee,
        addr?.division ?? '',
        addr?.district ?? '',
        csvDate(o.createdAt) + ', ' + csvTime(o.createdAt),
      ];

      // An order with no lines still gets one row, so it cannot vanish from
      // an export the staff are reconciling against.
      const items = o.items.length > 0 ? o.items : [null];
      for (const item of items)
        rows.push([...shared, ...csvLineCells(item), ...tail]);
    }

    return toOrderCsv(rows);
  }
}
