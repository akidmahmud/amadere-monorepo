import { Injectable } from '@nestjs/common';
import { EXCLUDE_POS_ONLY } from '../customers/pos-only';
import { EXCLUDE_SEEDED_REVIEWERS } from '@amader/shared';
import { PrismaService } from '../../common/prisma/prisma.service';
import { DashboardOverviewDto } from './dashboard.dto';
import { dhakaDate } from '../product-cost-history/dhaka-date';

const NON_CANCELED = { not: 'CANCELED' as const };

/**
 * Trashed orders are not orders any more.
 *
 * The Orders list filters `deleted_at IS NULL`; these cards did not, so a
 * binned order still counted towards Lifetime Sales and the status split, and
 * the dashboard disagreed with the screen staff actually work from.
 */
const LIVE_ORDERS = { deletedAt: null } as const;
// Soft-deleted rows sit in their own admin screens (Deleted Products /
// Deleted Customers), so the dashboard's totals must exclude them — otherwise
// the card disagrees with the count on the page it links to.
const LIVE = { deletedAt: null } as const;

/**
 * Midnight in Dhaka, expressed as the UTC instant it happened at.
 *
 * `new Date().setHours(0,0,0,0)` gives midnight in the SERVER's timezone. On a
 * UTC host that is 06:00 Dhaka, so every order placed between midnight and 6am
 * local counted as yesterday and vanished from "Today's Orders" — the whole
 * early-morning shift, missing, on exactly the card people check first.
 *
 * Fixed +06:00 rather than a tz library: Bangladesh has no DST, and the rest
 * of the codebase already pins the Dhaka day this way (see
 * customers.service.ts).
 */
function startOfDhakaToday(): Date {
  const nowInDhaka = new Date(Date.now() + 6 * 60 * 60 * 1000);
  const y = nowInDhaka.getUTCFullYear();
  const m = String(nowInDhaka.getUTCMonth() + 1).padStart(2, '0');
  const d = String(nowInDhaka.getUTCDate()).padStart(2, '0');
  return new Date(`${y}-${m}-${d}T00:00:00+06:00`);
}

@Injectable()
export class DashboardService {
  constructor(private readonly prisma: PrismaService) {}

  /**
   * Today's tiles: Order Manager orders, wholesale, and each physical store,
   * cancelled (and trashed) orders left out — the same rule as the Order
   * Manager, so the tiles add up to what staff see there.
   */
  private async todaySplit(startOfToday: Date, wholesaleOrders: number, wholesaleRevenue: number) {
    const [groups, stores] = await Promise.all([
      this.prisma.client.order.groupBy({
        by: ['channel', 'storeId'],
        where: { createdAt: { gte: startOfToday }, status: NON_CANCELED, ...LIVE_ORDERS },
        _count: { _all: true },
        _sum: { totalAmount: true },
      }),
      // Active physical shops, oldest first: Shimultoli, then In House, then
      // any new one appears after them on its own.
      this.prisma.client.store.findMany({
        where: { isOnlineStore: false, isActive: true },
        orderBy: { id: 'asc' },
        select: { id: true, name: true },
      }),
    ]);
    const money = (n: number) => (Math.round(n * 100) / 100).toString();
    const online = { orders: 0, revenue: 0 };
    const byStore = new Map<number, { orders: number; revenue: number }>();
    for (const g of groups) {
      const n = g._count._all;
      const v = Number(g._sum.totalAmount ?? 0);
      if (g.channel === 'POS') {
        const e = byStore.get(g.storeId ?? 0) ?? { orders: 0, revenue: 0 };
        e.orders += n;
        e.revenue += v;
        byStore.set(g.storeId ?? 0, e);
      } else {
        online.orders += n;
        online.revenue += v;
      }
    }
    // Active shops only. An inactive store can't sell (POS refuses), so
    // nothing is lost from the tiles; the total still counts every sale.
    const storeTiles = stores.map((s) => {
      const e = byStore.get(s.id) ?? { orders: 0, revenue: 0 };
      return { storeId: s.id, name: s.name, orders: e.orders, revenue: money(e.revenue) };
    });
    const posOrders = [...byStore.values()].reduce((a, e) => a + e.orders, 0);
    const posRevenue = [...byStore.values()].reduce((a, e) => a + e.revenue, 0);
    return {
      online: { orders: online.orders, revenue: money(online.revenue) },
      wholesale: { orders: wholesaleOrders, revenue: money(wholesaleRevenue) },
      stores: storeTiles,
      total: {
        orders: online.orders + wholesaleOrders + posOrders,
        revenue: money(online.revenue + wholesaleRevenue + posRevenue),
      },
    };
  }

  async overview(adminId: number): Promise<DashboardOverviewDto> {
    const admin = await this.prisma.client.adminUser.findUniqueOrThrow({
      where: { id: adminId },
      select: { isSuperAdmin: true },
    });
    if (!admin.isSuperAdmin) return this.staffOverview(adminId);

    const startOfToday = startOfDhakaToday();

    // ponytail: fixed 90 days. Make it a query param if anyone wants to change
    // the window from the UI.
    const TOP_CUSTOMERS_DAYS = 90;
    const topCustomersSince = new Date(
      Date.now() - TOP_CUSTOMERS_DAYS * 86_400_000,
    );

    const [
      revenueAgg,
      totalOrders,
      totalCustomers,
      totalProducts,
      completedOrders,
      completedAgg,
      pendingAgg,
      todayAgg,
      statusGroups,
      channelGroups,
      recentOrdersRaw,
      revenueOrders,
      itemsRaw,
      customerSpendRaw,
      wholesaleTodayAgg,
    ] = await Promise.all([
      this.prisma.client.order.aggregate({
        where: { status: NON_CANCELED, ...LIVE_ORDERS },
        _sum: { totalAmount: true },
      }),
      this.prisma.client.order.count({ where: LIVE_ORDERS }),
      // Excludes seeded review authors, which are customer rows only
      // because reviews.customer_id is NOT NULL. The top-customers list
      // below needs no such guard -- it is derived from order spend, and
      // a seeded author has no orders.
      this.prisma.client.customer.count({
        where: { ...LIVE, ...EXCLUDE_SEEDED_REVIEWERS, ...EXCLUDE_POS_ONLY },
      }),
      // Every product the Products page lists (any status), trash excluded —
      // it counted trashed products too, so the card read higher than the
      // "N products" total on that page.
      this.prisma.client.product.count({ where: LIVE }),
      this.prisma.client.order.count({
        where: { status: 'COMPLETED', ...LIVE_ORDERS },
      }),
      this.prisma.client.order.aggregate({
        where: { status: 'COMPLETED', ...LIVE_ORDERS },
        _sum: { totalAmount: true },
      }),
      this.prisma.client.order.aggregate({
        where: { status: 'PENDING', ...LIVE_ORDERS },
        _count: { _all: true },
        _sum: { totalAmount: true },
      }),
      // Every order placed today, whatever its status — that is what the card
      // says, so it must not quietly drop cancelled or unconfirmed ones.
      this.prisma.client.order.aggregate({
        where: { createdAt: { gte: startOfToday }, ...LIVE_ORDERS },
        _count: { _all: true },
        _sum: { totalAmount: true },
      }),
      this.prisma.client.order.groupBy({
        by: ['status'],
        where: LIVE_ORDERS,
        _count: { _all: true },
      }),
      this.prisma.client.order.groupBy({
        by: ['channel'],
        where: LIVE_ORDERS,
        _count: { _all: true },
      }),
      this.prisma.client.order.findMany({
        orderBy: { createdAt: 'desc' },
        take: 5,
        select: {
          id: true,
          orderNumber: true,
          totalAmount: true,
          status: true,
          createdAt: true,
          customer: { select: { firstName: true, lastName: true } },
          payments: {
            orderBy: { createdAt: 'desc' },
            take: 1,
            select: { provider: true },
          },
        },
      }),
      this.prisma.client.order.findMany({
        where: { status: NON_CANCELED },
        select: { totalAmount: true, createdAt: true },
      }),
      this.prisma.client.orderItem.findMany({
        where: { order: { status: NON_CANCELED }, productId: { not: null } },
        select: {
          productId: true,
          quantity: true,
          unitPrice: true,
          productNameSnapshot: true,
          product: { select: { slug: true } },
        },
      }),
      // COMPLETED only, and only recent ones.
      //
      // It used to rank by every status except CANCELED. Shop-wide that is
      // ~2,850 PENDING/PROCESSING orders against ~470 COMPLETED, so the list
      // ranked customers by money that had never been collected — the top
      // entry was 98.7% a single PROCESSING order that had sat unfulfilled for
      // six months. COMPLETED is also what the Customers module already means
      // by completedOrderCount, so the two now agree.
      //
      // The window is why it looked frozen: all-time, a handful of huge legacy
      // orders could never be displaced, so the same five names showed
      // indefinitely.
      this.prisma.client.order.groupBy({
        by: ['customerId'],
        where: {
          status: 'COMPLETED',
          createdAt: { gte: topCustomersSince },
          customerId: { not: null },
        },
        _sum: { totalAmount: true },
        _count: { _all: true },
        orderBy: { _sum: { totalAmount: 'desc' } },
        take: 5,
      }),
      // placedAt is a date-only column (the Dhaka day the order was placed).
      this.prisma.client.wholesaleOrder.aggregate({
        where: {
          placedAt: new Date(`${dhakaDate(new Date())}T00:00:00.000Z`),
          status: { not: 'CANCELLED' },
        },
        _count: { _all: true },
        _sum: { total: true },
      }),
    ]);

    // Bucket revenue by calendar month (real order history, not synthetic
    // weeks — the migrated data spans ~10 real months). "previousRevenue"
    // is the prior chronological month's real revenue, not a fake compare.
    const monthBuckets = new Map<string, number>();
    for (const o of revenueOrders) {
      const key = `${o.createdAt.getFullYear()}-${String(o.createdAt.getMonth() + 1).padStart(2, '0')}`;
      monthBuckets.set(
        key,
        (monthBuckets.get(key) ?? 0) + Number(o.totalAmount),
      );
    }
    const sortedMonths = [...monthBuckets.keys()].sort();
    const monthlyRevenue = sortedMonths.slice(-12).map((key, i, arr) => {
      const [year, month] = key.split('-');
      const label = new Date(Number(year), Number(month) - 1, 1).toLocaleString(
        'en',
        {
          month: 'short',
          year: '2-digit',
        },
      );
      const prevKey = sortedMonths[sortedMonths.indexOf(arr[i]) - 1];
      return {
        label,
        revenue: monthBuckets.get(key)!.toFixed(2),
        previousRevenue: (prevKey ? monthBuckets.get(prevKey) : 0)!.toFixed(2),
      };
    });

    const productTotals = new Map<
      number,
      { name: string; slug: string | null; revenue: number; unitsSold: number }
    >();
    for (const item of itemsRaw) {
      if (item.productId == null) continue;
      const existing = productTotals.get(item.productId);
      const revenue = Number(item.unitPrice) * item.quantity;
      if (existing) {
        existing.revenue += revenue;
        existing.unitsSold += item.quantity;
      } else {
        productTotals.set(item.productId, {
          name: item.productNameSnapshot,
          slug: item.product?.slug ?? null,
          revenue,
          unitsSold: item.quantity,
        });
      }
    }
    const topProducts = [...productTotals.entries()]
      .sort((a, b) => b[1].revenue - a[1].revenue)
      .slice(0, 5)
      .map(([id, p]) => ({
        id,
        slug: p.slug ?? '',
        name: p.name,
        revenue: p.revenue.toFixed(2),
        unitsSold: p.unitsSold,
      }));

    const customerIds = customerSpendRaw
      .map((c) => c.customerId)
      .filter((id): id is number => id !== null);
    const customers = customerIds.length
      ? await this.prisma.client.customer.findMany({
          where: { id: { in: customerIds } },
          select: { id: true, firstName: true, lastName: true },
        })
      : [];
    const customerNameById = new Map(
      customers.map((c) => [
        c.id,
        [c.firstName, c.lastName].filter(Boolean).join(' ') || 'Customer',
      ]),
    );
    const topCustomers = customerSpendRaw.map((c) => ({
      id: c.customerId!,
      name: customerNameById.get(c.customerId!) ?? 'Customer',
      orderCount: c._count._all,
      totalSpend: (c._sum.totalAmount ?? 0).toString(),
    }));

    const totalRevenue = revenueAgg._sum.totalAmount ?? 0;

    return {
      scope: 'global',
      totalRevenue: totalRevenue.toString(),
      totalOrders,
      totalCustomers,
      totalProducts,
      completedOrderRate: totalOrders > 0 ? completedOrders / totalOrders : 0,
      avgOrderValue:
        totalOrders > 0
          ? (Number(totalRevenue) / totalOrders).toFixed(2)
          : '0.00',
      todaySplit: await this.todaySplit(
        startOfToday,
        wholesaleTodayAgg._count._all,
        Number(wholesaleTodayAgg._sum.total ?? 0),
      ),
      today: {
        orders: todayAgg._count._all,
        revenue: (todayAgg._sum.totalAmount ?? 0).toString(),
      },
      // Wholesale & channel orders placed today (cancelled ones voided their
      // invoice, so they're left out). The Today Revenue card adds this in.
      todayWholesale: {
        orders: wholesaleTodayAgg._count._all,
        revenue: (wholesaleTodayAgg._sum.total ?? 0).toString(),
      },
      completed: {
        orders: completedOrders,
        revenue: (completedAgg._sum.totalAmount ?? 0).toString(),
      },
      pending: {
        orders: pendingAgg._count._all,
        revenue: (pendingAgg._sum.totalAmount ?? 0).toString(),
      },
      statusBreakdown: statusGroups.map((g) => ({
        status: g.status,
        count: g._count._all,
      })),
      ordersByChannel: channelGroups.map((g) => ({
        channel: g.channel,
        count: g._count._all,
      })),
      recentOrders: recentOrdersRaw.map((o) => ({
        id: o.id,
        orderNumber: o.orderNumber,
        customerName: o.customer
          ? [o.customer.firstName, o.customer.lastName]
              .filter(Boolean)
              .join(' ') || 'Customer'
          : 'Guest',
        total: o.totalAmount.toString(),
        status: o.status,
        createdAt: o.createdAt.toISOString(),
        paymentMethod:
          o.payments[0]?.provider && o.payments[0].provider !== 'COD'
            ? 'PAID'
            : 'COD',
      })),
      topCustomers,
      topCustomersWindowDays: TOP_CUSTOMERS_DAYS,
      monthlyRevenue,
      topProducts,
    };
  }

  // A staff member (not super admin) only sees their own workload — no
  // revenue figures, no other staff's data.
  private async staffOverview(adminId: number): Promise<DashboardOverviewDto> {
    const startOfToday = startOfDhakaToday();

    const [
      ordersTotal,
      ordersToday,
      statusGroups,
      customersTotal,
      recentOrdersRaw,
    ] = await Promise.all([
      this.prisma.client.order.count({ where: { assignedAdminId: adminId } }),
      this.prisma.client.order.count({
        where: {
          assignedAdminId: adminId,
          createdAt: { gte: startOfToday },
          ...LIVE_ORDERS,
        },
      }),
      this.prisma.client.order.groupBy({
        by: ['status'],
        where: { assignedAdminId: adminId },
        _count: { _all: true },
      }),
      this.prisma.client.customer.count({
        where: { assignedAdminId: adminId },
      }),
      this.prisma.client.order.findMany({
        where: { assignedAdminId: adminId },
        orderBy: { createdAt: 'desc' },
        take: 5,
        select: {
          id: true,
          orderNumber: true,
          totalAmount: true,
          status: true,
          createdAt: true,
          customer: { select: { firstName: true, lastName: true } },
          payments: {
            orderBy: { createdAt: 'desc' },
            take: 1,
            select: { provider: true },
          },
        },
      }),
    ]);

    return {
      scope: 'staff',
      recentOrders: recentOrdersRaw.map((o) => ({
        id: o.id,
        orderNumber: o.orderNumber,
        customerName: o.customer
          ? [o.customer.firstName, o.customer.lastName]
              .filter(Boolean)
              .join(' ') || 'Customer'
          : 'Guest',
        total: o.totalAmount.toString(),
        status: o.status,
        createdAt: o.createdAt.toISOString(),
        paymentMethod:
          o.payments[0]?.provider && o.payments[0].provider !== 'COD'
            ? 'PAID'
            : 'COD',
      })),
      myAssignedOrdersTotal: ordersTotal,
      myAssignedOrdersToday: ordersToday,
      myAssignedOrdersByStatus: statusGroups.map((g) => ({
        status: g.status,
        count: g._count._all,
      })),
      myAssignedCustomersTotal: customersTotal,
    };
  }
}
