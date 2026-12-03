import { Injectable } from '@nestjs/common';
import { Prisma } from '@amader/db';
import { PrismaService } from '../../common/prisma/prisma.service';
import {
  isRecoveredOrder,
  retailSourceOf,
  wholesaleSourceOf,
} from '../net-profit/daily-report/sources';
import { allSourceDefs } from '../net-profit/daily-report/settings';

/**
 * The tools the Amader MCP server offers. Every one is READ-ONLY: fixed,
 * written-here queries with checked arguments — no tool writes, and there is
 * no "run any SQL" tool. Customer phone numbers are masked.
 *
 * "Sales" everywhere = what the customer was billed (order total, delivery
 * included), cancelled and deleted orders excluded — the same figure the
 * Order Manager totals. Days are Asia/Dhaka calendar days (midnight to
 * midnight). Wholesale/channel sales use their placed date.
 */

export interface McpTool {
  name: string;
  title: string;
  description: string;
  inputSchema: Record<string, unknown>;
  run: (args: Record<string, unknown>) => Promise<unknown>;
}

class ToolInputError extends Error {}

const DAY_RE = /^\d{4}-\d{2}-\d{2}$/;
const DAY_MS = 86_400_000;
const DHAKA_MS = 6 * 3_600_000;
const MAX_DAYS = 400;
const WEEKDAYS = ['Sunday', 'Monday', 'Tuesday', 'Wednesday', 'Thursday', 'Friday', 'Saturday'];

const r2 = (n: number) => Math.round(n * 100) / 100;
const dhakaToday = () => new Date(Date.now() + DHAKA_MS).toISOString().slice(0, 10);
const addDays = (day: string, n: number) =>
  new Date(Date.parse(`${day}T00:00:00Z`) + n * DAY_MS).toISOString().slice(0, 10);
const weekdayOf = (day: string) => WEEKDAYS[new Date(`${day}T00:00:00Z`).getUTCDay()];
const maskPhone = (p: string | null | undefined) =>
  p ? `${p.slice(0, 5)}****${p.slice(-2)}` : null;

/** from/to (YYYY-MM-DD, Dhaka). Defaults: the last 30 days up to today. */
function range(args: Record<string, unknown>) {
  const to = typeof args.to === 'string' && args.to ? args.to : dhakaToday();
  const from = typeof args.from === 'string' && args.from ? args.from : addDays(to, -29);
  if (!DAY_RE.test(from) || !DAY_RE.test(to)) {
    throw new ToolInputError('Dates must be YYYY-MM-DD');
  }
  const days = (Date.parse(to) - Date.parse(from)) / DAY_MS + 1;
  if (days < 1) throw new ToolInputError('"from" must be on or before "to"');
  if (days > MAX_DAYS) throw new ToolInputError(`At most ${MAX_DAYS} days per question`);
  return {
    from,
    to,
    // UTC instants for created_at (stored in UTC): Dhaka midnight = 18:00 UTC the day before.
    start: new Date(Date.parse(`${from}T00:00:00Z`) - DHAKA_MS),
    end: new Date(Date.parse(`${to}T00:00:00Z`) + DAY_MS - DHAKA_MS),
    fromDate: new Date(`${from}T00:00:00Z`),
    toDate: new Date(`${to}T00:00:00Z`),
  };
}

const dateProps = {
  from: { type: 'string', description: 'First day, YYYY-MM-DD (Asia/Dhaka). Default: 30 days ago.' },
  to: { type: 'string', description: 'Last day, YYYY-MM-DD (Asia/Dhaka). Default: today.' },
};

interface DayRow {
  day: string;
  source: string;
  orders: number;
  sales: number;
}

@Injectable()
export class McpToolsService {
  constructor(private readonly prisma: PrismaService) {}

  /** key → label, e.g. WEB_DIRECT → Website, SHOP_3 → Shop – Amader Shimultoli. */
  private async sourceLabels(): Promise<Map<string, string>> {
    const db = this.prisma.client;
    const [channels, stores] = await Promise.all([
      db.wholesaleChannel.findMany({ select: { id: true, name: true } }),
      db.store.findMany({ select: { id: true, name: true } }),
    ]);
    return new Map(allSourceDefs(channels, stores).map((d) => [d.key, d.label]));
  }

  /** Orders and sales per Dhaka day per source (labelled). */
  private async dayRows(r: ReturnType<typeof range>): Promise<DayRow[]> {
    return (await this.dayData(r)).rows;
  }

  private async dayData(r: ReturnType<typeof range>): Promise<{ rows: DayRow[]; labels: string[] }> {
    const db = this.prisma.client;
    const [retail, wholesale, labels] = await Promise.all([
      db.$queryRaw<
        { day: string; channel: string; store_id: number | null; rec: boolean; orders: number; sales: number }[]
      >(Prisma.sql`
        SELECT to_char(o.created_at + interval '6 hours', 'YYYY-MM-DD') AS day,
               o.channel::text AS channel, o.store_id,
               (o.order_number LIKE 'REC-%') AS rec,
               count(*)::int AS orders,
               coalesce(sum(o.total_amount), 0)::float AS sales
        FROM orders o
        WHERE o.deleted_at IS NULL AND o.status <> 'CANCELED'
          AND o.created_at >= ${r.start} AND o.created_at < ${r.end}
        GROUP BY 1, 2, 3, 4`),
      db.$queryRaw<
        { day: string; type: 'WHOLESALE' | 'CHANNEL'; channel_id: number | null; orders: number; sales: number }[]
      >(Prisma.sql`
        SELECT to_char(w.placed_at, 'YYYY-MM-DD') AS day, w.type::text AS type, w.channel_id,
               count(*)::int AS orders, coalesce(sum(w.total), 0)::float AS sales
        FROM wholesale_orders w
        WHERE w.status <> 'CANCELLED'
          AND w.placed_at >= ${r.fromDate} AND w.placed_at <= ${r.toDate}
        GROUP BY 1, 2, 3`),
      this.sourceLabels(),
    ]);
    const label = (k: string) => labels.get(k) ?? (k.startsWith('SHOP') ? 'Shop sale' : k);
    const rows = [
      ...retail.map((x) => ({
        day: x.day,
        source: label(
          x.rec
            ? 'WEB_DIRECT'
            : retailSourceOf({ channel: x.channel, storeId: x.store_id, utmSource: null, referrerDomain: null }),
        ),
        orders: x.orders,
        sales: x.sales,
      })),
      ...wholesale.map((x) => ({
        day: x.day,
        source: label(wholesaleSourceOf({ type: x.type, channelId: x.channel_id })),
        orders: x.orders,
        sales: x.sales,
      })),
    ];
    return { rows, labels: [...new Set([...labels.values(), 'Shop sale'])] };
  }

  /** Optional source filter: case-insensitive part of the label ("website", "whatsapp", "shop"). */
  private filterSource(data: { rows: DayRow[]; labels: string[] }, source: unknown): DayRow[] {
    if (typeof source !== 'string' || !source.trim()) return data.rows;
    const q = source.trim().toLowerCase();
    if (!data.labels.some((l) => l.toLowerCase().includes(q))) {
      throw new ToolInputError(`No source matches "${source}". Sources: ${data.labels.join(', ')}`);
    }
    return data.rows.filter((x) => x.source.toLowerCase().includes(q));
  }

  readonly tools: McpTool[] = [
    {
      name: 'sales_by_day',
      title: 'Sales by day',
      description:
        'Orders and sales for every day in a period, split by sales source (Website, WhatsApp Official, ' +
        'WhatsApp Personal, Messenger, Telesale, each Shop, Wholesale, Cash Sale, Daraz…). Returns the best ' +
        'and worst day. Use `source` to look at one source only, e.g. "website" or "whatsapp" — answers ' +
        '"which day had the most website sales?". Sales = order total billed (delivery included), cancelled excluded.',
      inputSchema: {
        type: 'object',
        properties: {
          ...dateProps,
          source: { type: 'string', description: 'Optional: part of a source name, e.g. "website", "whatsapp", "shop", "wholesale".' },
        },
      },
      run: async (args) => {
        const r = range(args);
        const rows = this.filterSource(await this.dayData(r), args.source);
        const byDay = new Map<string, { orders: number; sales: number; sources: Record<string, number> }>();
        for (let d = r.from; d <= r.to; d = addDays(d, 1)) byDay.set(d, { orders: 0, sales: 0, sources: {} });
        for (const x of rows) {
          const e = byDay.get(x.day);
          if (!e) continue;
          e.orders += x.orders;
          e.sales += x.sales;
          e.sources[x.source] = r2((e.sources[x.source] ?? 0) + x.sales);
        }
        const days = [...byDay.entries()].map(([date, v]) => ({
          date,
          weekday: weekdayOf(date),
          orders: v.orders,
          sales: r2(v.sales),
          by_source: v.sources,
        }));
        const sorted = [...days].sort((a, b) => b.sales - a.sales);
        const total = days.reduce((s, d) => s + d.sales, 0);
        return {
          period: { from: r.from, to: r.to },
          source: typeof args.source === 'string' ? args.source : 'all',
          total_sales: r2(total),
          total_orders: days.reduce((s, d) => s + d.orders, 0),
          average_per_day: r2(total / days.length),
          best_day: sorted[0] ?? null,
          worst_day: sorted[sorted.length - 1] ?? null,
          days,
        };
      },
    },
    {
      name: 'sales_by_weekday',
      title: 'Sales by weekday',
      description:
        'Which day of the week sells most (Saturday…Friday): total and average sales per weekday over a ' +
        'period, overall and per source. Use a long period (e.g. 90 days) for a reliable pattern.',
      inputSchema: {
        type: 'object',
        properties: {
          ...dateProps,
          source: { type: 'string', description: 'Optional: part of a source name, e.g. "website", "whatsapp".' },
        },
      },
      run: async (args) => {
        const r = range(args);
        const rows = this.filterSource(await this.dayData(r), args.source);
        const count = new Map<string, number>();
        for (let d = r.from; d <= r.to; d = addDays(d, 1)) count.set(weekdayOf(d), (count.get(weekdayOf(d)) ?? 0) + 1);
        const agg = new Map<string, { orders: number; sales: number; sources: Record<string, number> }>();
        for (const x of rows) {
          const w = weekdayOf(x.day);
          const e = agg.get(w) ?? { orders: 0, sales: 0, sources: {} };
          e.orders += x.orders;
          e.sales += x.sales;
          e.sources[x.source] = r2((e.sources[x.source] ?? 0) + x.sales);
          agg.set(w, e);
        }
        const weekdays = WEEKDAYS.map((w) => {
          const e = agg.get(w) ?? { orders: 0, sales: 0, sources: {} };
          const n = count.get(w) ?? 0;
          return {
            weekday: w,
            days_in_period: n,
            total_sales: r2(e.sales),
            average_sales: n ? r2(e.sales / n) : 0,
            total_orders: e.orders,
            by_source: e.sources,
          };
        }).sort((a, b) => b.average_sales - a.average_sales);
        return { period: { from: r.from, to: r.to }, best_weekday: weekdays[0]?.weekday ?? null, weekdays };
      },
    },
    {
      name: 'sales_by_source',
      title: 'Sales by source and ad campaign',
      description:
        'Total orders and sales per source for a period, with each one\'s share, plus the website orders broken ' +
        'down by traffic source (utm_source): fbAds/fb = Facebook, GAds = Google Ads, google.com/bing.com = ' +
        'search, empty = direct. Answers "how much came from Facebook ads?".',
      inputSchema: { type: 'object', properties: { ...dateProps } },
      run: async (args) => {
        const r = range(args);
        const rows = await this.dayRows(r);
        const agg = new Map<string, { orders: number; sales: number }>();
        for (const x of rows) {
          const e = agg.get(x.source) ?? { orders: 0, sales: 0 };
          e.orders += x.orders;
          e.sales += x.sales;
          agg.set(x.source, e);
        }
        const total = [...agg.values()].reduce((s, e) => s + e.sales, 0);
        const utm = await this.prisma.client.$queryRaw<{ utm_source: string | null; orders: number; sales: number }[]>(Prisma.sql`
          SELECT nullif(trim(o.utm_source), '') AS utm_source, count(*)::int AS orders,
                 coalesce(sum(o.total_amount), 0)::float AS sales
          FROM orders o
          WHERE o.deleted_at IS NULL AND o.status <> 'CANCELED'
            AND (o.channel IN ('WEBSITE', 'APP') OR o.order_number LIKE 'REC-%')
            AND o.created_at >= ${r.start} AND o.created_at < ${r.end}
          GROUP BY 1 ORDER BY sales DESC`);
        return {
          period: { from: r.from, to: r.to },
          total_sales: r2(total),
          sources: [...agg.entries()]
            .map(([source, e]) => ({ source, orders: e.orders, sales: r2(e.sales), share_percent: total ? r2((e.sales / total) * 100) : 0 }))
            .sort((a, b) => b.sales - a.sales),
          website_traffic_sources: utm.map((u) => ({ utm_source: u.utm_source ?? '(direct / none)', orders: u.orders, sales: r2(u.sales) })),
        };
      },
    },
    {
      name: 'top_products',
      title: 'Best-selling products',
      description:
        'Best-selling products in a period across website, social, shop and wholesale sales, by revenue or by ' +
        'units. Revenue here is line value before order-level discounts.',
      inputSchema: {
        type: 'object',
        properties: {
          ...dateProps,
          limit: { type: 'integer', minimum: 1, maximum: 100, description: 'How many products. Default 10.' },
          sort_by: { type: 'string', enum: ['revenue', 'units'], description: 'Default revenue.' },
        },
      },
      run: async (args) => {
        const r = range(args);
        const limit = Math.min(100, Math.max(1, Number(args.limit) || 10));
        const rows = await this.prisma.client.$queryRaw<{ name: string; units: number; revenue: number; orders: number }[]>(Prisma.sql`
          SELECT name, sum(units)::int AS units, sum(revenue)::float AS revenue, sum(orders)::int AS orders FROM (
            SELECT i.product_name_snapshot AS name, sum(i.quantity) AS units,
                   sum(i.unit_price * i.quantity) AS revenue, count(DISTINCT i.order_id) AS orders
            FROM order_items i JOIN orders o ON o.id = i.order_id
            WHERE o.deleted_at IS NULL AND o.status <> 'CANCELED'
              AND o.created_at >= ${r.start} AND o.created_at < ${r.end}
            GROUP BY 1
            UNION ALL
            SELECT wi.name_snapshot, sum(wi.quantity), sum(wi.line_total), count(DISTINCT wi.order_id)
            FROM wholesale_order_items wi JOIN wholesale_orders w ON w.id = wi.order_id
            WHERE w.status <> 'CANCELLED' AND w.placed_at >= ${r.fromDate} AND w.placed_at <= ${r.toDate}
            GROUP BY 1
          ) t GROUP BY name`);
        const key = args.sort_by === 'units' ? 'units' : 'revenue';
        return {
          period: { from: r.from, to: r.to },
          sorted_by: key,
          products: rows
            .sort((a, b) => b[key] - a[key])
            .slice(0, limit)
            .map((p) => ({ name: p.name, units: p.units, revenue: r2(p.revenue), orders: p.orders })),
        };
      },
    },
    {
      name: 'stock_levels',
      title: 'Stock levels',
      description:
        'Online stock for products and their variants. Search by product name or SKU, and/or list only items ' +
        'at or below a quantity (e.g. below=10 for low stock). Shop (POS) stock is not included.',
      inputSchema: {
        type: 'object',
        properties: {
          search: { type: 'string', description: 'Optional: part of a product name (English or Bangla) or SKU.' },
          below: { type: 'integer', minimum: 0, description: 'Optional: only items with stock at or below this.' },
        },
      },
      run: async (args) => {
        const q = typeof args.search === 'string' && args.search.trim() ? `%${args.search.trim()}%` : null;
        const below = args.below === undefined || args.below === null ? null : Number(args.below);
        const rows = await this.prisma.client.$queryRaw<{ product: string; sku: string | null; variant_sku: string | null; stock: number; status: string }[]>(Prisma.sql`
          WITH names AS (
            SELECT product_id, max(name) FILTER (WHERE locale = 'EN') AS en, max(name) FILTER (WHERE locale = 'BN') AS bn
            FROM product_translations GROUP BY product_id
          )
          SELECT coalesce(n.en, n.bn, p.slug) AS product, p.sku, v.sku AS variant_sku,
                 coalesce(v.stock, p.stock)::int AS stock, coalesce(v.stock_status, p.stock_status)::text AS status
          FROM products p
          LEFT JOIN names n ON n.product_id = p.id
          LEFT JOIN product_variants v ON v.product_id = p.id AND p.has_variants AND NOT v.is_admin_only
          WHERE p.deleted_at IS NULL AND p.status = 'PUBLISHED'
            AND (${q}::text IS NULL OR n.en ILIKE ${q} OR n.bn ILIKE ${q} OR p.sku ILIKE ${q} OR v.sku ILIKE ${q})
            AND (${below}::int IS NULL OR coalesce(v.stock, p.stock) <= ${below})
          ORDER BY stock ASC, product
          LIMIT 200`);
        return { count: rows.length, items: rows };
      },
    },
    {
      name: 'order_lookup',
      title: 'Order / invoice details',
      description:
        'Full details of one order or invoice by its number: website/social orders (ORD-…, REC-…) and ' +
        'wholesale/channel invoices (WS-…). Items, prices, discount, delivery, total, status, payment, source. ' +
        'Customer phone is partly masked.',
      inputSchema: {
        type: 'object',
        properties: { order_number: { type: 'string', description: 'e.g. ORD-20261127-AEBD2D or WS-2611-0001' } },
        required: ['order_number'],
      },
      run: async (args) => {
        const num = typeof args.order_number === 'string' ? args.order_number.trim() : '';
        if (!num) throw new ToolInputError('order_number is required');
        const db = this.prisma.client;
        const o = await db.order.findFirst({
          where: { orderNumber: num, deletedAt: null },
          include: {
            items: { select: { productNameSnapshot: true, quantity: true, unitPrice: true, restockedQuantity: true } },
            addresses: { where: { type: 'SHIPPING' }, take: 1, select: { recipientName: true, phone: true, district: true, area: true } },
            payments: { orderBy: { createdAt: 'desc' }, select: { provider: true, status: true, amount: true } },
          },
        });
        if (o) {
          const a = o.addresses[0];
          const labels = await this.sourceLabels();
          const key = isRecoveredOrder(o.orderNumber)
            ? 'WEB_DIRECT'
            : retailSourceOf({ channel: o.channel, storeId: o.storeId, utmSource: null, referrerDomain: null });
          return {
            kind: 'retail order',
            order_number: o.orderNumber,
            placed_at: o.createdAt,
            status: o.status,
            source: labels.get(key) ?? key,
            utm_source: o.utmSource,
            customer: a ? { name: a.recipientName, phone: maskPhone(a.phone), district: a.district, area: a.area } : null,
            items: o.items.map((i) => ({
              name: i.productNameSnapshot,
              quantity: i.quantity,
              unit_price: Number(i.unitPrice),
              line_total: r2(Number(i.unitPrice) * i.quantity),
              returned: i.restockedQuantity || undefined,
            })),
            subtotal: Number(o.subTotal),
            discount: Number(o.discountAmount),
            delivery_charge: Number(o.shippingAmount),
            cod_fee: Number(o.codFee),
            vat: Number(o.taxAmount),
            total: Number(o.totalAmount),
            payments: o.payments.map((p) => ({ method: p.provider, status: p.status, amount: Number(p.amount) })),
          };
        }
        const w = await db.wholesaleOrder.findFirst({
          where: { orderNumber: num },
          include: {
            party: { select: { name: true, phone: true } },
            salesChannel: { select: { name: true } },
            items: { select: { nameSnapshot: true, quantity: true, unitPrice: true, lineTotal: true, returnedQty: true } },
            dues: { where: { voidedAt: null }, select: { id: true, docNo: true } },
          },
        });
        if (!w) throw new ToolInputError(`No order or invoice numbered ${num}`);
        const due = w.dues[0];
        const paid = due
          ? (
              await db.$queryRaw<{ paid: number }[]>(Prisma.sql`
                SELECT coalesce(sum(CASE WHEN direction = 'IN' THEN amount ELSE -amount END), 0)::float AS paid
                FROM ledger_entries WHERE due_id = ${due.id}`)
            )[0].paid
          : 0;
        return {
          kind: w.type === 'CHANNEL' ? `channel sale (${w.salesChannel?.name ?? 'channel'})` : 'wholesale',
          order_number: w.orderNumber,
          invoice_number: due?.docNo ?? null,
          placed_on: w.placedAt.toISOString().slice(0, 10),
          status: w.status,
          customer: { name: w.party.name, phone: maskPhone(w.party.phone) },
          items: w.items.map((i) => ({
            name: i.nameSnapshot,
            quantity: i.quantity,
            unit_price: Number(i.unitPrice),
            line_total: Number(i.lineTotal),
            returned: i.returnedQty || undefined,
          })),
          subtotal: Number(w.subtotal),
          discount: Number(w.discount),
          delivery_charge: Number(w.deliveryCharge),
          returned_value: Number(w.returnedAmount),
          total: Number(w.total),
          paid: r2(paid),
          due: r2(Math.max(0, Number(w.total) - paid)),
          payment_status: w.paymentStatus,
        };
      },
    },
    {
      name: 'wholesale_dues',
      title: 'Wholesale money owed',
      description:
        'Outstanding wholesale/channel invoices: who owes how much, oldest first, with each customer\'s total. ' +
        'Only invoices not yet fully paid.',
      inputSchema: { type: 'object', properties: {} },
      run: async () => {
        const rows = await this.prisma.client.$queryRaw<{ customer: string; order_number: string; invoice: string; placed_on: string; total: number; paid: number }[]>(Prisma.sql`
          SELECT p.name AS customer, w.order_number, d.doc_no AS invoice,
                 to_char(w.placed_at, 'YYYY-MM-DD') AS placed_on, d.amount::float AS total,
                 coalesce(sum(CASE WHEN le.direction = 'IN' THEN le.amount ELSE -le.amount END), 0)::float AS paid
          FROM dues d
          JOIN wholesale_orders w ON w.id = d.wholesale_order_id
          JOIN parties p ON p.id = w.party_id
          LEFT JOIN ledger_entries le ON le.due_id = d.id
          WHERE d.voided_at IS NULL AND d.kind = 'RECEIVABLE' AND w.status <> 'CANCELLED'
          GROUP BY 1, 2, 3, 4, 5
          HAVING d.amount::float - coalesce(sum(CASE WHEN le.direction = 'IN' THEN le.amount ELSE -le.amount END), 0) > 0.009
          ORDER BY placed_on`);
        const per = new Map<string, number>();
        for (const x of rows) per.set(x.customer, (per.get(x.customer) ?? 0) + x.total - x.paid);
        return {
          total_owed: r2(rows.reduce((s, x) => s + x.total - x.paid, 0)),
          by_customer: [...per.entries()].map(([customer, owed]) => ({ customer, owed: r2(owed) })).sort((a, b) => b.owed - a.owed),
          invoices: rows.map((x) => ({ ...x, owed: r2(x.total - x.paid) })),
        };
      },
    },
  ];

  /** Runs a tool. Bad input comes back as a readable message, not a crash. */
  async call(name: string, args: Record<string, unknown>) {
    const tool = this.tools.find((t) => t.name === name);
    if (!tool) return { error: `Unknown tool: ${name}` };
    try {
      return { result: await tool.run(args ?? {}) };
    } catch (e) {
      if (e instanceof ToolInputError) return { error: e.message };
      throw e;
    }
  }
}
