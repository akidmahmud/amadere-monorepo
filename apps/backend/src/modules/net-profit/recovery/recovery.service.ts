import { BadRequestException, Injectable, Logger, NotFoundException } from '@nestjs/common';
import { EventEmitter2, OnEvent } from '@nestjs/event-emitter';
import { Cron, CronExpression } from '@nestjs/schedule';
import { IncompleteOrder, Prisma } from '@amader/db';
import { PaginatedResult, normalizeBdPhone, phoneLookupCandidates } from '@amader/shared';
import { PrismaService } from '../../../common/prisma/prisma.service';
import { paginationArgs, toPaginatedResult } from '../../../common/pagination.util';
import { NetProfitSettingsService } from '../settings/net-profit-settings.service';
import { SmsService } from '../sms/sms.service';
import { CartCampaignsService } from '../cart-campaigns/cart-campaigns.service';
import { MergeTagsService } from '../merge-tags/merge-tags.service';
import { CART_UPDATED_EVENT } from '../../cart/cart.events';
import type { CartIdentity } from '../../cart/cart.service';
import type { CartUpdatedEvent } from '../../cart/cart.events';
import { ORDER_CREATED_EVENT } from '../../orders/orders.events';
import type { OrderCreatedEvent } from '../../orders/orders.events';
import { CheckoutAddressDto } from '../../orders/dto/checkout-address.dto';
import { toOrderAddressCreate } from '../../orders/order-address.util';
import { ConfigService } from '@nestjs/config';
import { SettingsService } from '../../settings/settings.service';
import { WhatsappSettingsService } from '../../whatsapp/whatsapp-settings.service';
import { SmtpEmailProvider } from '../cart-campaigns/providers/smtp-email.provider';
import { renderRecoveryEmail, RenderedRecoveryEmail } from './recovery-email.renderer';
import { DownloadsService } from '../../digital-products/downloads.service';
import { IncompleteOrderDto, toIncompleteOrderDto } from './recovery.mapper';
import { isOwnAddress } from '../../../common/client-ip';

const MAX_NAME = 80;
import { FraudService } from '../fraud/fraud.service';

const SETTINGS_NAMESPACE = 'recovery';

/** The editable half of the recovery email. */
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
 * `couponCode` is NOT part of RecoveryEmailCopy on purpose: that interface is
 * the saved template in Recovery > Settings, and a coupon attached to one
 * chase must never become the default on everyone else's.
 */
export type RecoveryEmailOverride = Partial<RecoveryEmailCopy> & { couponCode?: string };

export interface RecoverySettings {
  enabled: boolean;
  delayHours: number;
  maxAttempts: number;
  quietHoursStart: number; // 0-23, server-local
  quietHoursEnd: number;
  /** Editable copy for the recovery email. Everything else in that mail —
   *  logo, the product cards, totals, the WhatsApp button — is generated from
   *  real data and deliberately not text staff can get wrong. */
  emailSubject: string;
  emailHeading: string;
  emailMessage: string;
  emailCtaLabel: string;
  emailWhatsappLabel: string;
}

const RECOVERY_SETTINGS_DEFAULTS: RecoverySettings = {
  enabled: false,
  delayHours: 2,
  maxAttempts: 3,
  quietHoursStart: 22,
  quietHoursEnd: 8,
  // {{name}} is the shopper's name. Left as a token rather than baked in so
  // the greeting still reads correctly for a cart captured without one.
  emailSubject: '{{name}}, আপনার কার্টে পণ্য রয়ে গেছে — {{total}}',
  emailHeading: '{{name}}, আপনার কার্ট এখনও অপেক্ষা করছে',
  emailMessage:
    'আপনি যে পণ্যগুলো পছন্দ করেছিলেন সেগুলো আমরা সরিয়ে ফেলিনি — এখনও আপনার জন্য রাখা আছে। অর্ডারটি সম্পূর্ণ করতে চাইলে নিচের বাটনে ক্লিক করুন। কোনো প্রশ্ন থাকলে আমাদের হোয়াটসঅ্যাপে জানান, আমরা সাহায্য করতে প্রস্তুত।',
  emailCtaLabel: 'অর্ডার সম্পূর্ণ করুন',
  emailWhatsappLabel: 'হোয়াটসঅ্যাপে কথা বলুন',
};

/**
 * Which outcomes to list.
 *
 * "open" is what the abandonment funnel is FOR: carts still worth chasing.
 * A recovered cart is a customer who bought, and a cancelled one is a cart
 * staff already closed — neither is work to do, and leaving both in the
 * default view meant someone who completed an order was still sitting in the
 * "Cart Abandonment" list, which is exactly what it says they did not do.
 *
 * Deliberately NOT defaulted inside buildWhere: the list wants "open" and the
 * CSV export wants "all" (an export defaulting to open would leave the
 * cancelReason column empty in every row, which is the opposite of why that
 * column exists). Each caller states its own default.
 */
export type RecoveryOutcome = 'open' | 'recovered' | 'cancelled' | 'all';

export interface RecoveryListFilters {
  outcome?: RecoveryOutcome;
  /**
   * @deprecated superseded by `outcome`, and now inert on the list and export
   * endpoints — both controllers always supply an `outcome`, which takes
   * precedence. Kept only for `clearAll`, which passes it through and then
   * forces `recovered: false` itself regardless.
   */
  recovered?: boolean;
  /**
   * false = only carts with no reason written yet.
   *
   * This is the difference between the funnel LIST (everything still open,
   * whether or not someone has written on it) and the sidebar's workload
   * COUNT (what nobody has dealt with). Writing a reason is staff saying "I
   * have handled this", so it leaves the count without leaving the list.
   */
  hasReason?: boolean;
  /** "cart" | "checkout" | "otp" | "payment" */
  stage?: string;
  q?: string;
  from?: string;
  to?: string;
  /** A staff id as a string, or "none" for carts nobody is assigned to. */
  assignedAdminId?: string;
  /**
   * Restrict to these rows exactly. Used by the export, so "Export" on a
   * screen where rows are ticked means the ticked rows and not the whole
   * filtered set.
   */
  ids?: number[];
}

/** The attribution columns IncompleteOrder and Order share, by the same
 *  names, so recovery can copy them across untouched. */
export interface RecoveryAttribution {
  utmSource?: string;
  utmMedium?: string;
  utmCampaign?: string;
  utmTerm?: string;
  utmContent?: string;
  landingDomain?: string;
  landingPage?: string;
  referrerUrl?: string;
  referrerDomain?: string;
}

export interface CartSnapshotItem {
  productId: number;
  /**
   * Which variant/pack, when the product has them. Optional because rows
   * captured before this field existed do not carry it — their price still
   * comes through `unitPrice` below, which was always the real one.
   */
  variantId?: number | null;
  name: string;
  slug: string;
  quantity: number;
  /** What the shopper was actually being charged, at capture time. */
  unitPrice: string;
  imageUrl: string | null;
}

/**
 * "2 x Gawa Ghee | 1 x Kalojira Honey" from the cart snapshot.
 *
 * Multiplication sign is a plain "x", not the U+00D7 the admin table uses:
 * this string goes into a CSV that people open in Excel, where a stray
 * non-ASCII character in an otherwise ASCII column is a reliable way to get
 * mojibake in someone's spreadsheet.
 */
function formatCartProducts(cart: unknown, skus: Map<string, string>): string {
  const items = Array.isArray(cart) ? (cart as CartSnapshotItem[]) : [];
  return items
    .filter((i) => i && typeof i.name === 'string')
    // SKU, not the product name: the sheet this export feeds is keyed on the
    // code, and a Bengali product name is not something anyone looks up by.
    // Falls back to the name only where no SKU is recorded — an empty cell
    // would lose the line entirely.
    .map((i) => {
      const sku =
        (i.variantId ? skus.get(`v${i.variantId}`) : undefined) ??
        skus.get(`p${i.productId}`) ??
        i.name;
      return `${i.quantity} x ${sku}`;
    })
    .join(' | ');
}

function csvField(value: string | number | boolean): string {
  const s = String(value);
  return /[",\n]/.test(s) ? `"${s.replace(/"/g, '""')}"` : s;
}

// Same minimal quoted-field CSV parser used by BlockerService's import.
function parseCsv(text: string): string[][] {
  return text
    .split(/\r\n|\n/)
    .filter((line) => line.trim() !== '')
    .map((line) => {
      const fields: string[] = [];
      let cur = '';
      let inQuotes = false;
      for (let i = 0; i < line.length; i++) {
        const ch = line[i];
        if (inQuotes) {
          if (ch === '"' && line[i + 1] === '"') {
            cur += '"';
            i++;
          } else if (ch === '"') {
            inQuotes = false;
          } else {
            cur += ch;
          }
        } else if (ch === '"') {
          inQuotes = true;
        } else if (ch === ',') {
          fields.push(cur);
          cur = '';
        } else {
          cur += ch;
        }
      }
      fields.push(cur);
      return fields.map((f) => f.trim());
    });
}

// Captures via the existing `cart.updated` domain event — flagged as
// exactly this feature's hook since B5 (AGENTS.md: "PHASE 2 HOOK: abandoned-
// cart recovery ... via the cart.updated domain event"). Only captures the
// "cart" stage for now (the storefront doesn't yet emit a distinct
// checkout/payment-stage signal before an order completes) — a real,
// honest scope note, not a fake stage value.
@Injectable()
export class RecoveryService {
  private readonly logger = new Logger(RecoveryService.name);

  constructor(
    private readonly prisma: PrismaService,
    private readonly settings: NetProfitSettingsService,
    private readonly sms: SmsService,
    private readonly campaigns: CartCampaignsService,
    private readonly mergeTags: MergeTagsService,
    private readonly downloads: DownloadsService,
    private readonly siteSettings: SettingsService,
    private readonly whatsapp: WhatsappSettingsService,
    private readonly email: SmtpEmailProvider,
    private readonly config: ConfigService,
    private readonly fraud: FraudService,
    private readonly events: EventEmitter2,
  ) {}

  /**
   * Attach each row's cached courier-fraud verdict.
   *
   * One query for the whole page, cache-only — see IncompleteOrderDto.riskLevel
   * for why this must never trigger a live lookup.
   */
  private async withRisk(rows: IncompleteOrder[]): Promise<IncompleteOrderDto[]> {
    const phones = rows.map((r) => r.phone).filter((p): p is string => !!p);
    const byPhone = await this.fraud.latestByPhones(phones);
    const ips = [...new Set(rows.flatMap((r) => r.ipAddress ?? []))];
    const blocked = new Set(
      (
        await this.prisma.client.blockRule.findMany({
          where: {
            type: 'IP',
            value: { in: ips },
            isActive: true,
            OR: [{ expiresAt: null }, { expiresAt: { gt: new Date() } }],
          },
          select: { value: true },
        })
      ).map((r) => r.value),
    );
    const staffIds = [...new Set(rows.flatMap((r) => r.assignedAdminId ?? []))];
    const staff = new Map(
      (
        await this.prisma.client.adminUser.findMany({
          where: { id: { in: staffIds } },
          select: { id: true, firstName: true, lastName: true },
        })
      ).map((a) => [a.id, `${a.firstName} ${a.lastName}`.trim()]),
    );
    return rows.map((row) => {
      // latestByPhones keys on the normalized (+880…) form, and the DTO it
      // returns carries the local 01… form, so the lookup goes through the
      // same normalizer rather than the raw column.
      const key = row.phone ? (normalizeBdPhone(row.phone) ?? row.phone) : null;
      return {
        ...toIncompleteOrderDto(row, key ? byPhone.get(key) : undefined),
        ipBlocked: !!row.ipAddress && blocked.has(row.ipAddress),
        assignedAdminName: row.assignedAdminId ? (staff.get(row.assignedAdminId) ?? null) : null,
      };
    });
  }

  /** Same rule table as Order Blocker, so it can be undone from there. */
  async blockIp(id: number, adminId: number): Promise<void> {
    const row = await this.prisma.client.incompleteOrder.findUnique({
      where: { id },
      select: { ipAddress: true, name: true },
    });
    if (!row) throw new NotFoundException('Cart not found');
    if (!row.ipAddress || isOwnAddress(row.ipAddress)) {
      throw new BadRequestException('No visitor IP was recorded for this cart');
    }
    await this.prisma.client.blockRule.upsert({
      where: { type_value: { type: 'IP', value: row.ipAddress } },
      create: {
        type: 'IP',
        value: row.ipAddress,
        customerName: row.name,
        reason: 'Blocked from Cart Recovery',
        createdBy: adminId,
      },
      update: { isActive: true, expiresAt: null },
    });
  }

  /**
   * Build the abandoned-cart email for one row.
   *
   * Preview and send both go through here on purpose — a preview rendered
   * separately from what actually goes out is worse than none, because staff
   * would approve one email and mail another.
   */
  async buildRecoveryEmail(
    id: number,
    override?: RecoveryEmailOverride,
  ): Promise<RenderedRecoveryEmail & { to: string | null; name: string | null; copy: RecoveryEmailCopy }> {
    const row = await this.prisma.client.incompleteOrder.findUniqueOrThrow({ where: { id } });
    const [site, wa, settings] = await Promise.all([
      this.siteSettings.getSiteInfo(),
      this.whatsapp.getSettings(),
      this.getSettings(),
    ]);

    // Saved defaults, then whatever the sender edited in the modal. An
    // override is for THIS send only and is deliberately never written back —
    // personalising one chase must not silently change everyone else's.
    const copy: RecoveryEmailCopy = {
      subject: override?.subject?.trim() || settings.emailSubject,
      heading: override?.heading?.trim() || settings.emailHeading,
      message: override?.message?.trim() || settings.emailMessage,
      ctaLabel: override?.ctaLabel?.trim() || settings.emailCtaLabel,
      whatsappLabel: override?.whatsappLabel?.trim() || settings.emailWhatsappLabel,
    };

    const rendered = renderRecoveryEmail({
      copy,
      coupon: await this.resolveEmailCoupon(override?.couponCode),
      recipientName: row.name,
      cart: (row.cart as unknown as CartSnapshotItem[]) ?? [],
      subtotal: row.subtotal.toString(),
      logoUrl: site.logoUrl,
      siteUrl: this.config.get<string>('STOREFRONT_BASE_URL') ?? 'https://amadere.com',
      whatsappNumber: wa.phoneNumber || null,
      siteName: site.siteName || 'Amader™',
    });

    return { ...rendered, to: row.email, name: row.name, copy };
  }

  /**
   * Turns a typed coupon code into something the email can show.
   *
   * Validated HERE rather than trusted, and the send is refused outright when
   * the code will not work. Mailing a dead coupon is worse than mailing none:
   * the customer arrives, the code is rejected at checkout, and a cart that
   * was one nudge from converting is now a complaint.
   *
   * Deliberately NOT checked: per-customer usage limits and the minimum order
   * amount. Those depend on who ends up checking out and what is in the cart
   * by then, and the cart gate already enforces both at apply time.
   */
  private async resolveEmailCoupon(
    rawCode?: string,
  ): Promise<{ code: string; label: string } | null> {
    const code = rawCode?.trim();
    if (!code) return null;

    const discount = await this.prisma.client.discount.findUnique({
      where: { code },
    });
    if (!discount) throw new BadRequestException(`No coupon with the code ${code}`);
    if (discount.type !== 'COUPON') {
      throw new BadRequestException(
        `${code} is an automatic promotion, not a coupon customers enter`,
      );
    }
    if (discount.status !== 'PUBLISHED') {
      throw new BadRequestException(`${code} is not published, so it would be rejected at checkout`);
    }

    const now = new Date();
    if (discount.startsAt && discount.startsAt > now) {
      throw new BadRequestException(`${code} does not start until ${discount.startsAt.toDateString()}`);
    }
    if (discount.endsAt && discount.endsAt < now) {
      throw new BadRequestException(`${code} expired on ${discount.endsAt.toDateString()}`);
    }
    if (discount.maxUsesTotal !== null && discount.usedCount >= discount.maxUsesTotal) {
      throw new BadRequestException(`${code} has been fully used up`);
    }

    const amount =
      discount.valueType === 'PERCENTAGE'
        ? `${Number(discount.value)}% ছাড়`
        : discount.valueType === 'FREE_SHIPPING'
          ? 'ফ্রি ডেলিভারি'
          : `৳${Number(discount.value).toLocaleString('en-BD')} ছাড়`;

    return { code: discount.code as string, label: `আপনার জন্য ${amount}` };
  }

  /** Sends the email built above, and counts it as a recovery attempt so the
   *  funnel's attempt column reflects every channel, not just SMS. */
  async sendRecoveryEmail(
    id: number,
    override?: RecoveryEmailOverride,
  ): Promise<{ sent: boolean; error?: string }> {
    // Rendered from the SAME call the preview used, with the same override —
    // so what was approved on screen is what goes out.
    const built = await this.buildRecoveryEmail(id, override);
    if (!built.to) return { sent: false, error: 'This cart has no email address' };

    const result = await this.email.send(built.to, built.subject, built.text, { html: built.html });
    if (result.failed) return { sent: false, error: result.error ?? 'Email send failed' };

    await this.prisma.client.incompleteOrder.update({
      where: { id },
      data: { recoveryAttempts: { increment: 1 } },
    });
    return { sent: true };
  }

  async getSettings(): Promise<RecoverySettings> {
    return this.settings.getNamespace(SETTINGS_NAMESPACE, RECOVERY_SETTINGS_DEFAULTS);
  }

  async updateSettings(dto: Partial<RecoverySettings>): Promise<RecoverySettings> {
    await this.settings.setNamespace(SETTINGS_NAMESPACE, dto);
    return this.getSettings();
  }

  /**
   * The IncompleteOrder for this cart, if it is still an OPEN one.
   *
   * `cartId` is unique, so without this there is exactly one abandonment row
   * per cart for all time — and both capture paths would happily rewrite a
   * row staff had already closed. Reported: a cart was cancelled with a
   * reason, the same customer came back and abandoned again, and instead of a
   * new row appearing the cancelled one silently had its products swapped
   * underneath the recorded reason. The new abandonment was invisible and the
   * old reason no longer described what it was attached to.
   *
   * A closed row (cancelled, or recovered) is therefore DETACHED rather than
   * reused: it keeps its history — reason, products as they were, recovered
   * order — and gives the cart id up so the caller can open a fresh row.
   * `cartId` is nullable and Postgres allows many NULLs under a unique
   * constraint, so any number of closed rows can coexist for one cart.
   *
   * Returns null when the caller should create a new row.
   */
  private async openRowForCart(cartId: number) {
    const existing = await this.prisma.client.incompleteOrder.findUnique({ where: { cartId } });
    if (!existing) return null;
    if (!existing.canceledAt && !existing.recovered) return existing;

    await this.prisma.client.incompleteOrder.update({
      where: { id: existing.id },
      data: { cartId: null },
    });
    return null;
  }

  @OnEvent(CART_UPDATED_EVENT)
  async onCartUpdated(event: CartUpdatedEvent): Promise<void> {
    const cart = await this.prisma.client.cart.findUnique({
      where: { id: event.cartId },
      include: {
        items: {
          include: {
            product: {
              include: {
                translations: { where: { locale: 'EN' }, take: 1 },
                media: { where: { isPrimary: true }, include: { media: true }, take: 1 },
              },
            },
          },
        },
        customer: true,
      },
    });
    if (!cart || cart.items.length === 0) return;

    const subtotal = cart.items.reduce((sum, i) => sum.plus(i.unitPriceSnapshot.times(i.quantity)), new Prisma.Decimal(0));
    const snapshot: CartSnapshotItem[] = cart.items.map((i) => ({
      productId: i.productId,
      variantId: i.variantId,
      name: i.product.translations[0]?.name ?? i.product.slug,
      slug: i.product.slug,
      quantity: i.quantity,
      unitPrice: i.unitPriceSnapshot.toString(),
      imageUrl: i.product.media[0]?.media.url ?? null,
    }));

    const existing = await this.openRowForCart(cart.id);
    if (existing) {
      await this.prisma.client.incompleteOrder.update({
        where: { id: existing.id },
        data: { cart: snapshot as unknown as Prisma.InputJsonValue, subtotal, lastSeenAt: new Date() },
      });
      return;
    }

    const created = await this.prisma.client.incompleteOrder.create({
      data: {
        cartId: cart.id,
        customerId: cart.customerId,
        phone: cart.customer?.phone,
        email: cart.customer?.email,
        cart: snapshot as unknown as Prisma.InputJsonValue,
        subtotal,
        stage: 'cart',
      },
    });
    // ADDENDUM §C2 — enqueue campaign steps once, at first capture, not on
    // every subsequent cart edit (scheduledAt is relative to *this*
    // moment, the real abandonment point).
    await this.campaigns.enqueueForIncomplete(created.id);
  }

  /**
   * Record how far a shopper got in checkout, with whatever contact details
   * they typed.
   *
   * The `cart.updated` listener above only ever learns a phone or email when
   * the shopper is SIGNED IN — a guest's row is created with all three
   * contact fields null, which makes it unrecoverable and therefore noise.
   * This is the other half: the checkout form is where a guest actually
   * identifies themselves, so the details are folded onto the same row (keyed
   * by cart) as they are entered.
   *
   * Upserts rather than inserts, so a shopper who reaches checkout and then
   * triggers an OTP produces ONE row that advances `cart` -> `checkout` ->
   * `otp`, not three rows to chase separately.
   */
  async captureCheckoutStage(
    identity: CartIdentity,
    input: {
      stage: 'checkout' | 'otp';
      name?: string;
      phone?: string;
      email?: string;
      /** Whatever of the shipping form is filled in so far. */
      address?: Record<string, string | undefined>;
      /** Where the shopper came from, from the same 30-day cookie the
       *  checkout sends. This is the only chance to record it — once the
       *  cart is abandoned the cookie is out of reach. */
      attribution?: RecoveryAttribution;
      /** Visitor IP, so staff can block it from the Recovery list. */
      ip?: string;
    },
  ): Promise<void> {
    try {
      const cart = await this.prisma.client.cart.findFirst({
        where: identity.customerId
          ? { customerId: identity.customerId }
          : identity.guestToken
            ? { guestToken: identity.guestToken }
            : { id: -1 },
        include: {
          items: {
            include: {
              product: {
                include: {
                  translations: { where: { locale: 'EN' }, take: 1 },
                  media: { where: { isPrimary: true }, include: { media: true }, take: 1 },
                },
              },
            },
          },
        },
        orderBy: { updatedAt: 'desc' },
      });
      if (!cart || cart.items.length === 0) return;

      const subtotal = cart.items.reduce(
        (sum, i) => sum.plus(i.unitPriceSnapshot.times(i.quantity)),
        new Prisma.Decimal(0),
      );
      const snapshot: CartSnapshotItem[] = cart.items.map((i) => ({
        productId: i.productId,
        // Without this, a checkout-stage capture overwrote the cart.updated
        // snapshot and dropped the pack choice, so a recreated order fell
        // back to the product's default variant (250 g chosen -> 1 kg sent).
        variantId: i.variantId,
        name: i.product.translations[0]?.name ?? i.product.slug,
        slug: i.product.slug,
        quantity: i.quantity,
        unitPrice: i.unitPriceSnapshot.toString(),
        imageUrl: i.product.media[0]?.media.url ?? null,
      }));

      // Never overwrite a known value with an empty one: the OTP request
      // carries a phone but no name, and it must not wipe the name the
      // checkout-stage capture already stored.
      const contact = {
        // Capped: scammers paste whole addresses into the name box.
        ...(input.name?.trim() ? { name: input.name.trim().slice(0, MAX_NAME) } : {}),
        ...(input.phone?.trim() ? { phone: input.phone.trim() } : {}),
        ...(input.email?.trim() ? { email: input.email.trim() } : {}),
        ...(input.ip ? { ipAddress: input.ip } : {}),
      };

      // Only the parts actually typed. Merged over whatever is already
      // stored, for the same reason as the contact fields above: the OTP
      // request carries no address and must not erase the one the checkout
      // beacon captured a moment earlier.
      const typedAddress = Object.fromEntries(
        Object.entries(input.address ?? {})
          .map(([k, v]) => [k, typeof v === 'string' ? v.trim() : ''])
          .filter(([, v]) => v !== ''),
      );

      // First touch wins: only fields with a value are written, and on an
      // existing row they are only filled where it is still empty. A later
      // beacon arriving with an empty cookie (a shopper who came back
      // directly) must not erase the ad that originally brought them.
      const attribution = Object.fromEntries(
        Object.entries(input.attribution ?? {})
          .map(([k, v]) => [k, typeof v === 'string' ? v.trim() : ''])
          .filter(([, v]) => v !== ''),
      ) as RecoveryAttribution;

      const existing = await this.openRowForCart(cart.id);

      if (existing) {
        // Stage only ever moves FORWARD. A late cart.updated event (the
        // shopper edits a quantity on the OTP screen) must not demote an
        // `otp` row back to `cart`.
        const rank: Record<string, number> = { cart: 0, checkout: 1, otp: 2, payment: 3 };
        const stage =
          (rank[input.stage] ?? 0) > (rank[existing.stage] ?? 0) ? input.stage : existing.stage;
        const mergedAddress = {
          ...((existing.address as Record<string, unknown> | null) ?? {}),
          ...typedAddress,
        };
        await this.prisma.client.incompleteOrder.update({
          where: { id: existing.id },
          data: {
            ...contact,
            ...(Object.keys(mergedAddress).length > 0
              ? { address: mergedAddress as Prisma.InputJsonValue }
              : {}),
            // Only where the row has nothing yet — see the first-touch note
            // above.
            ...Object.fromEntries(
              Object.entries(attribution).filter(
                ([k]) => !(existing as unknown as Record<string, unknown>)[k],
              ),
            ),
            stage,
            cart: snapshot as unknown as Prisma.InputJsonValue,
            subtotal,
            lastSeenAt: new Date(),
          },
        });
        return;
      }

      const created = await this.prisma.client.incompleteOrder.create({
        data: {
          cartId: cart.id,
          customerId: cart.customerId,
          ...contact,
          ...(Object.keys(typedAddress).length > 0
            ? { address: typedAddress as Prisma.InputJsonValue }
            : {}),
          ...attribution,
          cart: snapshot as unknown as Prisma.InputJsonValue,
          subtotal,
          stage: input.stage,
        },
      });
      await this.campaigns.enqueueForIncomplete(created.id);
    } catch (err) {
      // Never let recovery bookkeeping break a checkout. A shopper pressing
      // Place Order must not see an error because an analytics row failed.
      this.logger.error(
        `captureCheckoutStage(${input.stage}) failed: ${err instanceof Error ? err.message : String(err)}`,
      );
    }
  }

  // Best-effort match: a completed order's shipping phone or the logged-in
  // customerId against an outstanding IncompleteOrder — exact for
  // logged-in customers, phone-based for guests (no other link exists
  // between a guest cart and a guest checkout).
  @OnEvent(ORDER_CREATED_EVENT)
  async onOrderCreated(event: OrderCreatedEvent): Promise<void> {
    const order = await this.prisma.client.order.findUnique({
      where: { id: event.orderId },
      include: { addresses: { where: { type: 'SHIPPING' }, take: 1 } },
    });
    if (!order) return;
    const phone = order.addresses[0]?.phone;

    const where: Prisma.IncompleteOrderWhereInput = {
      recovered: false,
      // A cancelled cart stays cancelled. Staff already decided its outcome,
      // and silently relabelling it "recovered" would overwrite the reason
      // they recorded.
      canceledAt: null,
      OR: [
        event.customerId ? { customerId: event.customerId } : undefined,
        // Every stored representation, not a bare equality. This DB holds
        // three live formats for one real number (see phoneLookupCandidates)
        // and the order's phone is normalized while older abandonment rows
        // may not be — an exact match therefore found nothing, which is why
        // customers who completed checkout stayed in the abandonment list.
        phone ? { phone: { in: phoneLookupCandidates(phone) } } : undefined,
      ].filter((c): c is NonNullable<typeof c> => c !== undefined),
    };

    // updateMany, not "the newest one": the complaint this fixes is that a
    // customer who bought was still being chased, and clearing only the most
    // recent row leaves every earlier one doing exactly that. Someone who
    // buys has been recovered — that is what the metric is supposed to mean.
    const candidates = await this.prisma.client.incompleteOrder.findMany({
      where,
      select: { id: true },
    });
    if (candidates.length === 0) return;

    await this.prisma.client.incompleteOrder.updateMany({
      where: { id: { in: candidates.map((c) => c.id) } },
      data: { recovered: true, recoveredOrderId: order.id },
    });
    // ADDENDUM §C2 stop condition — a recovered order cancels the rest of
    // that cart's scheduled campaign steps.
    for (const c of candidates) {
      await this.campaigns.skipRemaining(c.id);
    }
  }

  async list(page: number, pageSize: number, filters: RecoveryListFilters = {}): Promise<PaginatedResult<IncompleteOrderDto>> {
    const where = await this.buildWhere(filters);
    const [items, total] = await Promise.all([
      this.prisma.client.incompleteOrder.findMany({ where, orderBy: { lastSeenAt: 'desc' }, ...paginationArgs(page, pageSize) }),
      this.prisma.client.incompleteOrder.count({ where }),
    ]);
    return toPaginatedResult(await this.withRisk(items), total, page, pageSize);
  }

  // IncompleteOrder.customerId has no Prisma relation to Customer (a raw
  // FK-shaped int, matching the model's own comment about it being a soft
  // reference) — so a name search needs its own lookup rather than a
  // relation filter, folded into the same OR as the phone/email match.
  private async buildWhere(filters: RecoveryListFilters): Promise<Prisma.IncompleteOrderWhereInput> {
    const where: Prisma.IncompleteOrderWhereInput = {
      ...(filters.assignedAdminId
        ? {
            assignedAdminId:
              filters.assignedAdminId === 'none' ? null : Number(filters.assignedAdminId) || -1,
          }
        : {}),
      // Deleted carts are gone from every working view and every funnel
      // figure the moment they are deleted — the trash tab is the only place
      // they appear, and it queries for them explicitly rather than through
      // this builder.
      deletedAt: null,
      // An abandoned cart with no name, phone or email cannot be recovered by
      // anyone -- there is nobody to contact. Those rows are still CAPTURED
      // (a guest may identify themselves later at checkout, and the details
      // land on this same row), they are just not listed as work to do.
      //
      // In AND, not as a bare OR: the `q` search below assigns `where.OR`
      // outright, which would silently drop this requirement exactly when a
      // search is active.
      AND: [
        {
          OR: [
            { name: { not: null } },
            { phone: { not: null } },
            { email: { not: null } },
          ],
        },
      ],
    };
    if (filters.outcome && filters.outcome !== 'all') {
      if (filters.outcome === 'open') {
        where.recovered = false;
        where.canceledAt = null;
      } else if (filters.outcome === 'recovered') {
        where.recovered = true;
      } else {
        where.canceledAt = { not: null };
      }
    } else if (!filters.outcome && filters.recovered !== undefined) {
      where.recovered = filters.recovered;
    }
    if (filters.hasReason === false) where.cancelReason = null;
    else if (filters.hasReason === true) where.cancelReason = { not: null };
    if (filters.stage) where.stage = filters.stage;
    if (filters.ids?.length) where.id = { in: filters.ids };
    if (filters.from || filters.to) {
      where.lastSeenAt = {
        ...(filters.from ? { gte: new Date(filters.from) } : {}),
        ...(filters.to ? { lte: new Date(filters.to) } : {}),
      };
    }
    if (filters.q) {
      const q = filters.q.trim();
      const matchingCustomers = await this.prisma.client.customer.findMany({
        where: { OR: [{ firstName: { contains: q, mode: 'insensitive' } }, { lastName: { contains: q, mode: 'insensitive' } }] },
        select: { id: true },
      });
      where.OR = [
        ...phoneLookupCandidates(q).map((c) => ({ phone: { contains: c, mode: 'insensitive' as const } })),
        { email: { contains: q, mode: 'insensitive' as const } },
        // The name typed at checkout, which for a guest is the only name
        // there is -- the customer-table lookup above cannot find them.
        { name: { contains: q, mode: 'insensitive' as const } },
        ...(matchingCustomers.length > 0 ? [{ customerId: { in: matchingCustomers.map((c) => c.id) } }] : []),
      ];
    }
    return where;
  }

  private static readonly TRASH_RETENTION_DAYS = 30;

  /**
   * Delete a cart — soft, and reversible for 30 days.
   *
   * This replaced the old "cancel" action rather than sitting beside it: both
   * meant "staff are done with this cart", and having two was a distinction
   * nobody using the page could act on. A reason is optional here, unlike
   * cancelling, because it is editable in place from the trash tab afterwards
   * — demanding one up front just meant people typed "x" to get past it.
   */
  async softDelete(id: number, reason?: string): Promise<IncompleteOrderDto> {
    const existing = await this.prisma.client.incompleteOrder.findUniqueOrThrow({ where: { id } });
    if (existing.deletedAt) throw new BadRequestException('That cart is already in the trash');

    const row = await this.prisma.client.incompleteOrder.update({
      where: { id },
      data: {
        deletedAt: new Date(),
        ...(reason?.trim() ? { cancelReason: reason.trim() } : {}),
      },
    });
    // A deleted cart must stop receiving win-back messages immediately —
    // the same reason cancelling did this.
    await this.campaigns.skipRemaining(id);
    return toIncompleteOrderDto(row);
  }

  /** Trash listing. `daysRemaining` is what the row has left before purge. */
  async listDeleted(page = 1, pageSize = 20, q?: string): Promise<PaginatedResult<IncompleteOrderDto>> {
    const trimmed = q?.trim();
    const where: Prisma.IncompleteOrderWhereInput = {
      deletedAt: { not: null },
      ...(trimmed
        ? {
            OR: [
              { name: { contains: trimmed, mode: 'insensitive' } },
              { phone: { contains: trimmed, mode: 'insensitive' } },
              { email: { contains: trimmed, mode: 'insensitive' } },
              { cancelReason: { contains: trimmed, mode: 'insensitive' } },
            ],
          }
        : {}),
    };
    const [rows, total] = await Promise.all([
      this.prisma.client.incompleteOrder.findMany({
        where,
        orderBy: { deletedAt: 'desc' },
        ...paginationArgs(page, pageSize),
      }),
      this.prisma.client.incompleteOrder.count({ where }),
    ]);
    return toPaginatedResult(await this.withRisk(rows), total, page, pageSize);
  }

  /** Put a deleted cart back. Its reason is kept — it is the note on why it
   *  was binned, and is still worth reading after a restore. */
  async restore(id: number): Promise<IncompleteOrderDto> {
    const existing = await this.prisma.client.incompleteOrder.findUniqueOrThrow({ where: { id } });
    if (!existing.deletedAt) throw new BadRequestException('That cart is not in the trash');
    const row = await this.prisma.client.incompleteOrder.update({
      where: { id },
      data: { deletedAt: null },
    });
    return toIncompleteOrderDto(row);
  }

  /**
   * Edit the reason in place, from the funnel table or the trash tab.
   *
   * Writing a reason does NOT change the cart's outcome. The row stays exactly
   * where it is in the funnel — staff want to keep seeing it, and a cart that
   * disappeared the moment someone typed in a cell read as data loss. What a
   * reason changes is the WORKLOAD count: see `hasReason` in buildWhere, which
   * is how the sidebar badge stops counting a cart someone has dealt with.
   */
  /** Who is chasing this cart (null = nobody). */
  async assign(id: number, assignedAdminId: number | null): Promise<{ id: number; assignedAdminId: number | null }> {
    if (assignedAdminId !== null) {
      const staff = await this.prisma.client.adminUser.findFirst({
        where: { id: assignedAdminId, deletedAt: null, status: 'ACTIVE' },
        select: { id: true },
      });
      if (!staff) throw new BadRequestException('That staff member does not exist or is inactive');
    }
    const row = await this.prisma.client.incompleteOrder.update({
      where: { id },
      data: { assignedAdminId },
      select: { id: true, assignedAdminId: true },
    });
    return row;
  }

  /** Active staff a cart can be assigned to. */
  async assignableStaff(): Promise<{ id: number; name: string }[]> {
    const rows = await this.prisma.client.adminUser.findMany({
      where: { deletedAt: null, status: 'ACTIVE' },
      orderBy: [{ firstName: 'asc' }, { lastName: 'asc' }],
      select: { id: true, firstName: true, lastName: true },
    });
    return rows.map((a) => ({ id: a.id, name: `${a.firstName} ${a.lastName}`.trim() }));
  }

  async updateReason(id: number, reason: string, adminId?: number): Promise<IncompleteOrderDto> {
    await this.prisma.client.incompleteOrder.findUniqueOrThrow({ where: { id } });
    // Whoever writes the reason takes the cart (last writer wins).
    const claim = reason.trim() && adminId ? { assignedAdminId: adminId } : {};
    const row = await this.prisma.client.incompleteOrder.update({
      where: { id },
      // Cleared rather than stored blank when emptied, so "no reason given"
      // is one state and not two — and so clearing it puts the cart back into
      // the pending count.
      data: { cancelReason: reason.trim() || null, ...claim },
    });
    return toIncompleteOrderDto(row);
  }

  /** Permanently remove anything binned more than 30 days ago. Mirrors
   *  BlogPostsService.purgeExpiredTrash, including the schedule. */
  @Cron(CronExpression.EVERY_DAY_AT_3AM)
  async purgeExpiredTrash(): Promise<number> {
    const cutoff = new Date(Date.now() - RecoveryService.TRASH_RETENTION_DAYS * 86_400_000);
    const { count } = await this.prisma.client.incompleteOrder.deleteMany({
      where: { deletedAt: { lt: cutoff } },
    });
    if (count > 0) {
      this.logger.log(`Purged ${count} abandoned cart(s) from trash (past 30-day retention).`);
    }
    return count;
  }

  // Only clears unrecovered rows — a recovered row is a real conversion
  // record (links to a real order), not abandonment noise to bulk-delete.
  async clearAll(filters: RecoveryListFilters = {}): Promise<number> {
    // Never deletes a recovered OR a cancelled cart. Recovered rows are the
    // record that the funnel worked; cancelled rows carry the reason someone
    // typed, which is the entire point of cancelling a cart rather than
    // deleting it — a bulk "clear" that quietly destroyed those reasons would
    // undo the feature.
    const where = { ...(await this.buildWhere(filters)), recovered: false, canceledAt: null };
    const result = await this.prisma.client.incompleteOrder.deleteMany({ where });
    return result.count;
  }

  async exportCsv(filters: RecoveryListFilters = {}): Promise<string> {
    const rows = await this.prisma.client.incompleteOrder.findMany({
      where: await this.buildWhere(filters),
      orderBy: { lastSeenAt: 'desc' },
    });
    const skus = await this.cartSkuLookup(rows.map((r) => r.cart));
    const header = [
      'id',
      'name',
      'phone',
      'email',
      // What they were actually going to buy. Without it the export says
      // someone abandoned 1,250 taka and nothing about of what, which is the
      // one thing that makes the row actionable.
      'skus',
      'subtotal',
      'stage',
      'recovered',
      'canceled',
      'cancelReason',
      'recoveryAttempts',
      'lastSeenAt',
      'createdAt',
    ];
    const lines = [header.join(',')];
    for (const r of rows) {
      lines.push(
        [
          r.id,
          r.name ?? '',
          r.phone ?? '',
          r.email ?? '',
          formatCartProducts(r.cart, skus),
          r.subtotal.toString(),
          r.stage,
          r.recovered,
          r.canceledAt ? 'true' : 'false',
          r.cancelReason ?? '',
          r.recoveryAttempts,
          r.lastSeenAt.toISOString(),
          r.createdAt.toISOString(),
        ]
          .map(csvField)
          .join(','),
      );
    }
    return lines.join('\n');
  }

  /**
   * `productId`/`variantId` -> SKU for every item across these carts, keyed
   * `p<id>` / `v<id>`. The cart snapshot stores the display name captured at
   * the time, never the SKU, so the codes have to be read back off the
   * catalogue. Two queries for the whole export, not one per row.
   */
  private async cartSkuLookup(carts: unknown[]): Promise<Map<string, string>> {
    const productIds = new Set<number>();
    const variantIds = new Set<number>();
    for (const cart of carts) {
      const items = (Array.isArray(cart) ? cart : []) as CartSnapshotItem[];
      for (const i of items) {
        if (i?.productId) productIds.add(i.productId);
        if (i?.variantId) variantIds.add(i.variantId);
      }
    }
    const [products, variants] = await Promise.all([
      productIds.size
        ? this.prisma.client.product.findMany({ where: { id: { in: [...productIds] } }, select: { id: true, sku: true } })
        : Promise.resolve([]),
      variantIds.size
        ? this.prisma.client.productVariant.findMany({ where: { id: { in: [...variantIds] } }, select: { id: true, sku: true } })
        : Promise.resolve([]),
    ]);
    const map = new Map<string, string>();
    for (const p of products) if (p.sku) map.set(`p${p.id}`, p.sku);
    for (const v of variants) if (v.sku) map.set(`v${v.id}`, v.sku);
    return map;
  }

  // Columns: phone,email,subtotal — recreates bare incomplete-order rows
  // (no cart items, since a CSV can't carry a real product catalog
  // reference reliably) for merging abandonment data from another system.
  async importCsv(csvText: string): Promise<{ imported: number; skipped: number }> {
    const rows = parseCsv(csvText);
    let imported = 0;
    let skipped = 0;
    for (const row of rows) {
      const [phone, email, subtotalRaw] = row;
      if (phone?.toLowerCase() === 'phone') continue; // header row
      if (!phone && !email) {
        skipped++;
        continue;
      }
      const subtotal = Number(subtotalRaw) || 0;
      await this.prisma.client.incompleteOrder.create({
        data: { phone: phone || undefined, email: email || undefined, cart: [], subtotal, stage: 'cart' },
      });
      imported++;
    }
    return { imported, skipped };
  }

  // Admin "create real order from this abandoned cart" (Recovery/Cart
  // Abandonment parity) — recreates a real order from the stored cart
  // snapshot using each product's *current* price (the snapshot's price is
  // historical, matching the plugin's own simplicity here: no coupon/
  // discount replay, no fraud/blocker/OTP gates — this is a staff action on
  // behalf of a customer who already tried to buy, not a live checkout).
  /** JSON-sourced money, or null when it is not a usable number. */
  private parseDecimal(raw: unknown): Prisma.Decimal | null {
    if (typeof raw !== 'string' && typeof raw !== 'number') return null;
    try {
      const d = new Prisma.Decimal(raw);
      return d.isFinite() && d.greaterThanOrEqualTo(0) ? d : null;
    } catch {
      return null;
    }
  }

  async createOrderFromIncomplete(id: number, dto: CheckoutAddressDto): Promise<{ orderId: number; orderNumber: string }> {
    const incomplete = await this.prisma.client.incompleteOrder.findUniqueOrThrow({ where: { id } });
    if (incomplete.recovered) throw new Error('This cart has already been recovered');

    const snapshot = (incomplete.cart as unknown as CartSnapshotItem[]) ?? [];
    if (snapshot.length === 0) throw new Error('This cart has no items to recreate');

    const productIds = snapshot.map((i) => i.productId);
    const products = await this.prisma.client.product.findMany({
      where: { id: { in: productIds } },
      // Variants carry their own price: a `hasVariants` product has NULL
      // price/salePrice on the Product row itself (see the schema note), so
      // pricing from Product alone yields zero for every such item.
      include: { variants: { select: { id: true, price: true, salePrice: true, sku: true } } },
    });
    const productById = new Map(products.map((p) => [p.id, p]));

    const items = snapshot.map((i) => {
      const product = productById.get(i.productId);
      const variant = i.variantId
        ? product?.variants.find((v) => v.id === i.variantId)
        : undefined;

      // The SNAPSHOT price wins. It is what the shopper was actually being
      // charged when they walked away, which is the whole point of recreating
      // their cart — and it is the only source that is right for a variant
      // product, whose Product row holds no price at all.
      //
      // This was the bug: pricing came from `p.salePrice ?? p.price ?? 0`, so
      // every variant product came back as 0 taka in Order Manager. The
      // intended `?? snapshot.unitPrice` fallback never fired either, because
      // the map DID hold that product id — with a value of zero.
      //
      // Parsed rather than trusted blindly (it is JSON), and 0 is a legitimate
      // value (a free ebook), so only a genuinely unparseable price falls
      // through to the live one.
      const snapshotPrice = this.parseDecimal(i.unitPrice);
      const unitPrice =
        snapshotPrice ??
        variant?.salePrice ??
        variant?.price ??
        product?.salePrice ??
        product?.price ??
        new Prisma.Decimal(0);

      return {
        productId: i.productId,
        variantId: variant?.id ?? null,
        quantity: i.quantity,
        unitPrice,
        name: i.name,
        // Snapshotted like checkout does: the courier booking describes the
        // parcel by SKU, and without one it fell back to the long product
        // names and Steadfast refused it (over 255 characters).
        sku: variant?.sku ?? product?.sku ?? null,
        // Reused from the same load, so a staff-recreated digital order still
        // snapshots DIGITAL and doesn't land in the courier dispatch queue.
        productType: product?.productType ?? 'PHYSICAL',
      };
    });
    const subTotal = items.reduce((sum, i) => sum.plus(i.unitPrice.times(i.quantity)), new Prisma.Decimal(0));

    const order = await this.prisma.client.order.create({
      data: {
        orderNumber: `REC-${Date.now().toString(36).toUpperCase()}`,
        customerId: incomplete.customerId,
        // The cart was filled on the storefront — staff only pressed the
        // button that turned it back into an order, so the CHANNEL is the
        // website. Stated rather than left to the schema default, so a change
        // to that default can never silently reclassify recovered sales.
        channel: 'WEBSITE',
        // The SOURCE, though, is whatever originally brought the shopper in —
        // the Facebook/TikTok/Instagram ad that filled the cart in the first
        // place. It used to be hardcoded to 'website' because
        // IncompleteOrder carried no UTM columns and there was nothing to
        // inherit; now there is, and crediting the ad is the point: a cart
        // that needed chasing is still revenue that campaign produced.
        //
        // Falls back to 'website' for carts captured before those columns
        // existed, and for shoppers who arrived with no campaign at all.
        utmSource: incomplete.utmSource ?? 'website',
        utmMedium: incomplete.utmMedium,
        utmCampaign: incomplete.utmCampaign,
        utmTerm: incomplete.utmTerm,
        utmContent: incomplete.utmContent,
        landingDomain: incomplete.landingDomain,
        landingPage: incomplete.landingPage,
        referrerUrl: incomplete.referrerUrl,
        referrerDomain: incomplete.referrerDomain,
        subTotal,
        totalAmount: subTotal,
        // Private (staff) note: the customer note is printed for the courier
        // and sent to Steadfast, and this is internal.
        staffNote: 'Recreated from an abandoned cart by staff.',
        items: {
          create: items.map((i) => ({
            productId: i.productId,
            variantId: i.variantId,
            productNameSnapshot: i.name,
            skuSnapshot: i.sku,
            unitPrice: i.unitPrice,
            quantity: i.quantity,
            productTypeSnapshot: i.productType,
          })),
        },
        addresses: {
          create: [
            toOrderAddressCreate(dto, 'SHIPPING'),
            toOrderAddressCreate(dto, 'BILLING'),
          ],
        },
        statusHistory: { create: { status: 'PENDING', note: 'Order recreated from abandoned cart' } },
        payments: { create: { provider: 'COD', status: 'PENDING', amount: subTotal } },
      },
    });

    await this.prisma.client.incompleteOrder.update({
      where: { id },
      data: { recovered: true, recoveredOrderId: order.id },
    });
    await this.campaigns.skipRemaining(id);

    // Same gap as AdminOrderCreationService — the snapshot carries
    // productTypeSnapshot: 'DIGITAL' for any digital line, but this order was
    // built with a raw tx.order.create rather than checkout(), so nothing
    // else creates the locked entitlement. Without this, a staff-recreated
    // ebook order pays fine and unlockForOrder later just matches zero rows.
    await this.downloads.createForOrder(order.id);

    // Like the New Order panel: CustomerOrderEventListener links (or creates
    // by phone) the customer, so the order shows in the Customer dashboard.
    this.events.emit(ORDER_CREATED_EVENT, {
      orderId: order.id,
      customerId: order.customerId,
    } satisfies OrderCreatedEvent);

    return { orderId: order.id, orderNumber: order.orderNumber };
  }

  /**
   * Staff giving up on a cart, with the reason recorded.
   *
   * Deliberately not a delete: the reason is the point — it is what turns a
   * pile of dead carts into something you can read a pattern out of ("price",
   * "duplicate order", "customer unreachable"). Deleting the row throws that
   * away along with the cart itself.
   *
   * Stops any queued win-back messages, for the same reason recovering does:
   * continuing to SMS someone whose cart staff have explicitly written off is
   * the worst of both worlds.
   */
  async cancel(id: number, reason: string): Promise<IncompleteOrderDto> {
    const existing = await this.prisma.client.incompleteOrder.findUniqueOrThrow({ where: { id } });
    if (existing.recovered) {
      throw new BadRequestException('This cart was already recovered, so there is nothing to cancel');
    }
    const trimmed = reason.trim();
    if (!trimmed) throw new BadRequestException('A cancellation reason is required');

    const row = await this.prisma.client.incompleteOrder.update({
      where: { id },
      data: { canceledAt: new Date(), cancelReason: trimmed },
    });
    await this.campaigns.skipRemaining(id);
    return toIncompleteOrderDto(row);
  }

  /**
   * A recovered order was cancelled: its cart goes back to the open Recovery
   * list so staff can chase it again. Win-back campaigns are not restarted.
   */
  async reopenFromOrder(orderId: number): Promise<{ reopened: number }> {
    const order = await this.prisma.client.order.findUnique({
      where: { id: orderId },
      select: { status: true },
    });
    if (!order) throw new NotFoundException('Order not found');
    if (order.status !== 'CANCELED')
      throw new BadRequestException('Cancel the order first');
    const { count } = await this.prisma.client.incompleteOrder.updateMany({
      where: { recoveredOrderId: orderId },
      data: { recovered: false, recoveredOrderId: null },
    });
    if (!count)
      throw new NotFoundException('This order did not come from Recovery');
    return { reopened: count };
  }

  async recoveryRate(): Promise<{ total: number; recovered: number; ratePercent: number; recoveredValue: string }> {
    // Deleted carts leave the rate calculation as well. Leaving them in would
    // mean deleting a pile of dead carts quietly moved the recovery rate,
    // which is a reporting number people act on.
    const [total, recoveredRows] = await Promise.all([
      this.prisma.client.incompleteOrder.count({ where: { deletedAt: null } }),
      this.prisma.client.incompleteOrder.findMany({
        where: { recovered: true, deletedAt: null },
        select: { subtotal: true },
      }),
    ]);
    const recoveredValue = recoveredRows.reduce((sum, r) => sum.plus(r.subtotal), new Prisma.Decimal(0));
    return {
      total,
      recovered: recoveredRows.length,
      ratePercent: total > 0 ? Number(((recoveredRows.length / total) * 100).toFixed(1)) : 0,
      recoveredValue: recoveredValue.toString(),
    };
  }

  async sendRecovery(id: number): Promise<void> {
    const row = await this.prisma.client.incompleteOrder.findUniqueOrThrow({ where: { id } });
    if (!row.phone) {
      this.logger.warn(`IncompleteOrder #${id} has no phone — cannot send recovery SMS`);
      return;
    }

    const template = await this.prisma.client.smsTemplate.findUnique({ where: { key: 'recovery' } });
    if (!template || !template.enabled) return;

    const body = await this.mergeTags.render(template.bodyEn, {
      customerId: row.customerId,
      phone: row.phone,
      email: row.email,
      amount: row.subtotal.toString(),
      cart: (row.cart as unknown as CartSnapshotItem[]) ?? [],
    });
    await this.sms.send(row.phone, body, 'recovery');
    await this.prisma.client.incompleteOrder.update({
      where: { id },
      data: { recoveryAttempts: { increment: 1 } },
    });
  }

  // Hourly sweep — finds rows stale past `delayHours` with attempts left,
  // skips outside the configured quiet-hours window (checked against
  // server-local time; deferred to the next hourly tick, not dropped).
  @Cron(CronExpression.EVERY_HOUR)
  async sweep(): Promise<void> {
    const settings = await this.getSettings();
    if (!settings.enabled) return;

    const hour = new Date().getHours();
    const inQuietHours =
      settings.quietHoursStart < settings.quietHoursEnd
        ? hour >= settings.quietHoursStart && hour < settings.quietHoursEnd
        : hour >= settings.quietHoursStart || hour < settings.quietHoursEnd;
    if (inQuietHours) return;

    const cutoff = new Date(Date.now() - settings.delayHours * 60 * 60 * 1000);
    const stale = await this.prisma.client.incompleteOrder.findMany({
      where: {
        recovered: false,
        phone: { not: null },
        lastSeenAt: { lt: cutoff },
        recoveryAttempts: { lt: settings.maxAttempts },
      },
    });

    for (const row of stale) {
      await this.sendRecovery(row.id);
    }
    if (stale.length > 0) this.logger.log(`Recovery sweep sent ${stale.length} SMS`);
  }
}
