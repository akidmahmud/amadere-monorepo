import { Module } from '@nestjs/common';
import { APP_GUARD } from '@nestjs/core';
import { ConfigModule } from '@nestjs/config';
import { EventEmitterModule } from '@nestjs/event-emitter';
import { ScheduleModule } from '@nestjs/schedule';
import { ThrottlerModule } from '@nestjs/throttler';
import { ClientThrottlerGuard } from './common/throttler/client-throttler.guard';
import * as Joi from 'joi';
import * as path from 'node:path';
import { PrismaModule } from './common/prisma/prisma.module';
import { RevalidationModule } from './common/revalidation/revalidation.module';
import { CoreAuthModule } from './common/auth/core-auth.module';
import { AuditLogModule } from './common/audit-log/audit-log.module';
import { CredentialsModule } from './common/credentials/credentials.module';
import { HealthModule } from './health/health.module';
import { AuthModule } from './modules/auth/auth.module';
import { CatalogFeedModule } from './modules/catalog-feed/catalog-feed.module';
import { RbacModule } from './modules/rbac/rbac.module';
import { AdminUsersModule } from './modules/admin-users/admin-users.module';
import { MediaModule } from './modules/media/media.module';
import { DigitalProductsModule } from './modules/digital-products/digital-products.module';
import { BrandsModule } from './modules/brands/brands.module';
import { AuthorsModule } from './modules/authors/authors.module';
import { CategoriesModule } from './modules/categories/categories.module';
import { TagsModule } from './modules/tags/tags.module';
import { AttributesModule } from './modules/attributes/attributes.module';
import { ProductsModule } from './modules/products/products.module';
import { SearchModule } from './modules/search/search.module';
import { DiscountsModule } from './modules/discounts/discounts.module';
import { UpsellBarModule } from './modules/upsell-bar/upsell-bar.module';
import { GiftVouchersModule } from './modules/gift-vouchers/gift-vouchers.module';
import { CartModule } from './modules/cart/cart.module';
import { PaymentsModule } from './modules/payments/payments.module';
import { OrdersModule } from './modules/orders/orders.module';
import { CourierModule } from './modules/courier/courier.module';
import { CustomersModule } from './modules/customers/customers.module';
import { LeadsModule } from './modules/leads/leads.module';
import { ReviewsModule } from './modules/reviews/reviews.module';
import { NewsletterModule } from './modules/newsletter/newsletter.module';
import { NewsletterCampaignsModule } from './modules/newsletter-campaigns/newsletter-campaigns.module';
import { NewsletterSegmentsModule } from './modules/newsletter-segments/newsletter-segments.module';
import { NewsletterTemplatesModule } from './modules/newsletter-templates/newsletter-templates.module';
import { NewsletterTagsModule } from './modules/newsletter-tags/newsletter-tags.module';
import { DashboardModule } from './modules/dashboard/dashboard.module';
import { TrafficModule } from './modules/traffic/traffic.module';
import { BlogCategoriesModule } from './modules/blog-categories/blog-categories.module';
import { BlogTagsModule } from './modules/blog-tags/blog-tags.module';
import { BlogPostsModule } from './modules/blog-posts/blog-posts.module';
import { PagesModule } from './modules/pages/pages.module';
import { SeoModule } from './modules/seo/seo.module';
import { RedirectsModule } from './modules/redirects/redirects.module';
import { SitemapModule } from './modules/sitemap/sitemap.module';
import { InvoiceSettingsModule } from './modules/invoice-settings/invoice-settings.module';
import { InvoiceTemplateSettingsModule } from './modules/invoice-template-settings/invoice-template-settings.module';
import { ShippingLabelSettingsModule } from './modules/shipping-label-settings/shipping-label-settings.module';
import { EmailSettingsModule } from './modules/email-settings/email-settings.module';
import { EmailTemplatesModule } from './modules/email-templates/email-templates.module';
import { AnalyticsModule } from './modules/analytics/analytics.module';
import { WhatsappModule } from './modules/whatsapp/whatsapp.module';
import { SettingsModule } from './modules/settings/settings.module';
import { MenusModule } from './modules/menus/menus.module';
import { AnnouncementsModule } from './modules/announcements/announcements.module';
import { CollectionsModule } from './modules/collections/collections.module';
import { HomepageSectionsModule } from './modules/homepage-sections/homepage-sections.module';
import { FooterModule } from './modules/footer/footer.module';
import { ShippingZonesModule } from './modules/shipping-zones/shipping-zones.module';
import { ShippingRulesModule } from './modules/shipping-rules/shipping-rules.module';
import { CustomerCampaignsModule } from './modules/net-profit/customer-campaigns/customer-campaigns.module';
import { PromoVideosModule } from './modules/promo-videos/promo-videos.module';
import { NetProfitModule } from './modules/net-profit/net-profit.module';
import { McpModule } from './modules/mcp/mcp.module';
import { WholesaleModule } from './modules/wholesale/wholesale.module';
import { StoresModule } from './modules/stores/stores.module';
import { StockModule } from './modules/stock/stock.module';
import { PosModule } from './modules/pos/pos.module';
import { ProductCostHistoryModule } from './modules/product-cost-history/product-cost-history.module';
import { PushModule } from './modules/push/push.module';

@Module({
  imports: [
    ConfigModule.forRoot({
      isGlobal: true,
      envFilePath: path.resolve(__dirname, '../../../.env'),
      validationSchema: Joi.object({
        NODE_ENV: Joi.string()
          .valid('development', 'production', 'test')
          .default('development'),
        PORT: Joi.number().port().default(3000),
        // Off in production unless explicitly set — the OpenAPI spec maps the
        // entire admin API surface. See the comment in main.ts. Outside
        // production Swagger is always on and this is ignored.
        SWAGGER_ENABLED: Joi.string().valid('true', 'false').optional(),
        DATABASE_URL: Joi.string().uri().required(),
        ADMIN_JWT_ACCESS_SECRET: Joi.string().min(16).required(),
        ADMIN_JWT_REFRESH_SECRET: Joi.string().min(16).required(),
        CUSTOMER_JWT_ACCESS_SECRET: Joi.string().min(16).required(),
        CUSTOMER_JWT_REFRESH_SECRET: Joi.string().min(16).required(),
        CREDENTIALS_ENCRYPTION_KEY: Joi.string().min(16).required(),
        SUPER_ADMIN_EMAIL: Joi.string().email().required(),
        SUPER_ADMIN_PASSWORD: Joi.string().min(8).required(),
        // Read-only MCP server key (Authorization: Bearer). Unset = MCP off.
        MCP_API_KEY: Joi.string().min(32).optional(),
        // Optional: R2 credentials arrive later (AGENTS.md §6), app must boot
        // without them — only an actual media upload attempt needs these.
        R2_ACCOUNT_ID: Joi.string().optional(),
        R2_ACCESS_KEY_ID: Joi.string().optional(),
        R2_SECRET_ACCESS_KEY: Joi.string().optional(),
        R2_BUCKET: Joi.string().optional(),
        R2_PUBLIC_BASE_URL: Joi.string().optional(),
        // Host that serves /cdn-cgi/image/ — must be on our Cloudflare
        // zone, unlike the R2 bucket's own domain. Optional: the catalog
        // feeds fall back to cdn.amadere.com.
        MEDIA_CDN_BASE_URL: Joi.string().optional(),
        // Optional: Steadfast credentials arrive later — app must boot
        // without them, only a dispatch attempt needs these.
        STEADFAST_API_KEY: Joi.string().optional(),
        STEADFAST_SECRET_KEY: Joi.string().optional(),
        // Optional: absolute origin for sitemap/canonical/structured-data
        // URLs (e.g. https://amadere.com). Without it, URLs are relative —
        // fine for local dev, must be set before this hits production.
        STOREFRONT_BASE_URL: Joi.string().optional(),
        // Optional: shared with apps/web's REVALIDATE_SECRET — lets admin
        // saves trigger on-demand ISR revalidation instead of waiting for
        // the page's timed revalidate window. App boots fine without it;
        // RevalidationService just no-ops.
        REVALIDATE_SECRET: Joi.string().optional(),
        // Optional: server-side analytics forwarding (AGENTS.md §6) — app
        // must boot without any of these, each provider just no-ops.
        GA4_MEASUREMENT_ID: Joi.string().optional(),
        GA4_API_SECRET: Joi.string().optional(),
        META_PIXEL_ID: Joi.string().optional(),
        META_ACCESS_TOKEN: Joi.string().optional(),
        TIKTOK_PIXEL_CODE: Joi.string().optional(),
        TIKTOK_ACCESS_TOKEN: Joi.string().optional(),
      }),
    }),
    ThrottlerModule.forRoot([{ ttl: 60000, limit: 120 }]),
    EventEmitterModule.forRoot(),
    ScheduleModule.forRoot(),
    PrismaModule,
    RevalidationModule,
    CoreAuthModule,
    AuditLogModule,
    CredentialsModule,
    HealthModule,
    AuthModule,
    CatalogFeedModule,
    RbacModule,
    AdminUsersModule,
    MediaModule,
    DigitalProductsModule,
    BrandsModule,
    AuthorsModule,
    CategoriesModule,
    TagsModule,
    AttributesModule,
    ProductsModule,
    SearchModule,
    DiscountsModule,
    UpsellBarModule,
    GiftVouchersModule,
    CartModule,
    PaymentsModule,
    OrdersModule,
    CourierModule,
    CustomersModule,
    LeadsModule,
    ReviewsModule,
    NewsletterModule,
    NewsletterCampaignsModule,
    NewsletterSegmentsModule,
    NewsletterTemplatesModule,
    NewsletterTagsModule,
    DashboardModule,
    TrafficModule,
    BlogCategoriesModule,
    BlogTagsModule,
    BlogPostsModule,
    PagesModule,
    SeoModule,
    RedirectsModule,
    SitemapModule,
    InvoiceSettingsModule,
    InvoiceTemplateSettingsModule,
    ShippingLabelSettingsModule,
    EmailSettingsModule,
    EmailTemplatesModule,
    AnalyticsModule,
    WhatsappModule,
    SettingsModule,
    MenusModule,
    AnnouncementsModule,
    CollectionsModule,
    HomepageSectionsModule,
    FooterModule,
    ShippingZonesModule,
    ShippingRulesModule,
    CustomerCampaignsModule,
    PromoVideosModule,
    PushModule,
    NetProfitModule,
    WholesaleModule,
    StoresModule,
    StockModule,
    PosModule,
    ProductCostHistoryModule,
    McpModule,
  ],
  providers: [{ provide: APP_GUARD, useClass: ClientThrottlerGuard }],
})
export class AppModule {}
