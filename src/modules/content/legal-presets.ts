import type { Prisma } from "../../generated/prisma/client.js";

function divider(id: string) {
  return {
    id,
    type: "divider",
    props: { style: "solid", thickness: 1, width: "full", align: "left", color: "#E6DFD5", spacing: "sm" },
  };
}

function headingBlock(id: string, eyebrow: string, heading: string, body: string, size: "medium" | "large" = "medium") {
  return {
    id,
    type: "heading_text",
    props: { eyebrow, heading, body, size, align: "left" },
  };
}

export const PRIVACY_POLICY_BLOCKS = [
  {
    id: "pp-hero-sec",
    type: "section",
    props: {
      background: "custom",
      bgColor: "#F2ECE4",
      padding: "lg",
      maxWidth: "normal",
      align: "center",
      gap: "md",
    },
    children: [
      {
        id: "pp-hero-cols",
        type: "columns",
        props: { gap: "lg", ratio: "67-33", align: "top", stackOnMobile: true, reverseOnMobile: false },
        children: [
          {
            id: "pp-hero-left",
            type: "column",
            props: { gap: "sm", align: "left", background: "none", padding: "none" },
            children: [
              headingBlock(
                "pp-hero-heading",
                "TRUST & DATA GOVERNANCE · PRIVACY v2.4 · Effective Dec 10, 2026",
                "Privacy Policy",
                "How Voryntis collects, isolates, and protects merchant store data, end-customer checkout records, and developer API telemetry across our multi-tenant commerce infrastructure.",
                "large",
              ),
            ],
          },
          {
            id: "pp-hero-right",
            type: "column",
            props: {
              gap: "sm",
              align: "left",
              background: "custom",
              bgColor: "#FFFFFF",
              padding: "md",
              borderStyle: "solid",
              borderWidth: 1,
              borderColor: "#E6DFD5",
              radius: "md",
            },
            children: [
              headingBlock(
                "pp-hero-callout",
                "DATA PROTECTION",
                "Tenant Isolation Guarantee",
                "Every merchant storefront operates with logically isolated catalog, order, and CRM records. We never sell or cross-market your store data.",
                "medium",
              ),
            ],
          },
        ],
      },
    ],
  },
  {
    id: "pp-body-sec",
    type: "section",
    props: { background: "none", padding: "lg", maxWidth: "normal", align: "center", gap: "md" },
    children: [
      {
        id: "pp-body-cols",
        type: "columns",
        props: { gap: "lg", ratio: "33-67", align: "top", stackOnMobile: true, reverseOnMobile: false },
        children: [
          {
            id: "pp-sidebar-col",
            type: "column",
            props: { gap: "md", align: "left", background: "none", padding: "none", sticky: true },
            children: [
              {
                id: "pp-toc",
                type: "table_of_contents",
                props: {
                  heading: "TABLE OF CONTENTS",
                  items: [
                    { label: "Information We Collect", anchor: "#pp-1" },
                    { label: "Multi-Tenant Data Isolation", anchor: "#pp-2" },
                    { label: "Payments & Financial Data", anchor: "#pp-3" },
                    { label: "Cookies, Bilingual & Analytics", anchor: "#pp-4" },
                    { label: "Data Retention Schedule", anchor: "#pp-5" },
                    { label: "Your Rights & CSV / API Export", anchor: "#pp-6" },
                    { label: "Contact & Policy Updates", anchor: "#pp-7" },
                  ],
                },
              },
              {
                id: "pp-desk-card",
                type: "column",
                props: {
                  gap: "sm",
                  align: "left",
                  background: "custom",
                  bgColor: "#006E65",
                  textColor: "#FBF6EF",
                  padding: "md",
                  radius: "md",
                },
                children: [
                  headingBlock(
                    "pp-desk-heading",
                    "PRIVACY DESK",
                    "Data & Privacy Requests",
                    "Need a Data Processing Addendum (DPA) or GDPR/local export request?\n\nprivacy@voryntis.com",
                    "medium",
                  ),
                ],
              },
            ],
          },
          {
            id: "pp-content-col",
            type: "column",
            props: { gap: "md", align: "left", background: "none", padding: "none" },
            children: [
              headingBlock(
                "pp-1",
                "01 · COLLECTION",
                "Information We Collect",
                "When you register a Voryntis merchant account, we collect account credentials, business name, billing currency (BDT or USD), custom domain DNS records, and role-based team member profiles (Owner, Admin, Catalog Manager, Content Editor).\n\nStorefront Customer Data: Names, shipping addresses, phone numbers, and order histories processed on your storefront on your behalf.\n\nSecurity & Audit Logs: TOTP MFA verification events, IP timestamps, API key usage, and webhook delivery statuses.",
              ),
              divider("pp-div-1"),
              headingBlock(
                "pp-2",
                "02 · ARCHITECTURE",
                "Multi-Tenant Data Isolation",
                "Voryntis provisions isolated tenant namespaces for each subdomain and connected custom domain. Customer lists, affiliate payout batches, and abandoned-cart recovery sequences belong strictly to the originating merchant.",
              ),
              divider("pp-div-2"),
              headingBlock(
                "pp-3",
                "03 · PAYMENTS",
                "Payments & Financial Data",
                "Card transactions, bKash, and Nagad authorizations are processed via PCI-DSS compliant gateway tokens. Voryntis never stores raw card numbers or mobile-wallet PINs on platform servers. Cash on Delivery (COD) records store only fulfillment status and settlement amounts.",
              ),
              divider("pp-div-3"),
              headingBlock(
                "pp-4",
                "04 · TELEMETRY",
                "Cookies, Bilingual Preferences & Analytics",
                "Essential session cookies maintain cart state, language selection (EN / BN), and admin authentication. Optional affiliate referral tracking links use first-party attribution cookies with configurable fraud-review windows.",
              ),
              divider("pp-div-4"),
              headingBlock(
                "pp-5",
                "05 · RETENTION",
                "Data Retention Schedule",
                "We retain store records only as long as needed for active operations and statutory tax compliance.",
              ),
              {
                id: "pp-5-table",
                type: "data_table",
                props: {
                  tableCsv: [
                    "Data Category | Retention Window | Deletion Method",
                    "Merchant Storefront & Catalog | Active subscription + 30 days | Automated purge",
                    "Order & Tax Invoices | 7 years (statutory compliance) | Encrypted archive",
                    "Admin Audit & Webhook Logs | 180 days rolling | Rolling rotation",
                  ].join("\n"),
                },
              },
              divider("pp-div-5"),
              headingBlock(
                "pp-6",
                "06 · CONTROL",
                "Your Rights & CSV / API Export",
                "Merchants may export catalogs, customer segments, and order ledgers at any time via built-in CSV export or REST API keys. End customers may request access, correction, or erasure through the merchant's store contact or by emailing our Privacy Desk.",
              ),
              divider("pp-div-6"),
              headingBlock(
                "pp-7",
                "07 · CONTACT",
                "Contact & Policy Updates",
                "We notify store owners via email and the /admin dashboard at least 14 days before material changes take effect. Direct privacy inquiries to privacy@voryntis.com.",
              ),
            ],
          },
        ],
      },
    ],
  },
];

export const TERMS_CONDITIONS_BLOCKS = [
  {
    id: "tc-hero-sec",
    type: "section",
    props: {
      background: "custom",
      bgColor: "#3B281C",
      textColor: "#F6E1CE",
      padding: "lg",
      maxWidth: "normal",
      align: "center",
      gap: "md",
    },
    children: [
      {
        id: "tc-hero-cols",
        type: "columns",
        props: { gap: "lg", ratio: "67-33", align: "top", stackOnMobile: true, reverseOnMobile: false },
        children: [
          {
            id: "tc-hero-left",
            type: "column",
            props: { gap: "sm", align: "left", background: "none", padding: "none" },
            children: [
              headingBlock(
                "tc-hero-heading",
                "PLATFORM AGREEMENT · TERMS v2.4 · Effective Dec 10, 2026",
                "Terms & Conditions",
                "The commercial terms governing your use of Voryntis storefronts, custom domain SSL provisioning, subscription tiers, payment integrations, and developer APIs.",
                "large",
              ),
            ],
          },
          {
            id: "tc-hero-right",
            type: "column",
            props: {
              gap: "sm",
              align: "left",
              background: "custom",
              bgColor: "#533A2A",
              textColor: "#F6E1CE",
              padding: "md",
              borderStyle: "solid",
              borderWidth: 1,
              borderColor: "#B89C82",
              radius: "md",
            },
            children: [
              headingBlock(
                "tc-hero-callout",
                "TRIAL TERMS",
                "14-Day Free Trial",
                "All new stores begin with a 14-day trial. Cancel before trial end in /admin with zero charges.",
                "medium",
              ),
            ],
          },
        ],
      },
    ],
  },
  {
    id: "tc-body-sec",
    type: "section",
    props: { background: "none", padding: "lg", maxWidth: "normal", align: "center", gap: "md" },
    children: [
      {
        id: "tc-body-cols",
        type: "columns",
        props: { gap: "lg", ratio: "33-67", align: "top", stackOnMobile: true, reverseOnMobile: false },
        children: [
          {
            id: "tc-sidebar-col",
            type: "column",
            props: { gap: "md", align: "left", background: "none", padding: "none", sticky: true },
            children: [
              {
                id: "tc-toc",
                type: "table_of_contents",
                props: {
                  heading: "AGREEMENT CLAUSES",
                  items: [
                    { label: "Account & Store Provisioning", anchor: "#tc-1" },
                    { label: "Subscriptions, Quotas & Billing", anchor: "#tc-2" },
                    { label: "Custom Domains & Automated SSL", anchor: "#tc-3" },
                    { label: "Acceptable Use & Store Suspension", anchor: "#tc-4" },
                    { label: "Intellectual Property & AI Copy", anchor: "#tc-5" },
                    { label: "Limitation of Liability & SLA", anchor: "#tc-6" },
                    { label: "Governing Law & Legal Notices", anchor: "#tc-7" },
                  ],
                },
              },
              {
                id: "tc-desk-card",
                type: "column",
                props: {
                  gap: "sm",
                  align: "left",
                  background: "custom",
                  bgColor: "#4D0F28",
                  textColor: "#FFFFFF",
                  padding: "md",
                  radius: "md",
                },
                children: [
                  headingBlock(
                    "tc-desk-heading",
                    "LEGAL & COMPLIANCE",
                    "Enterprise & Legal Desk",
                    "Questions about Enterprise Pro SLAs, B2B wholesale terms, or custom billing?\n\nlegal@voryntis.com",
                    "medium",
                  ),
                ],
              },
            ],
          },
          {
            id: "tc-content-col",
            type: "column",
            props: { gap: "md", align: "left", background: "none", padding: "none" },
            children: [
              headingBlock(
                "tc-1",
                "01 · ELIGIBILITY",
                "Account & Store Provisioning",
                "By creating a store on Voryntis, you confirm that you are at least 18 years old and authorized to bind your business entity. Store Owners are responsible for managing RBAC permissions and enabling TOTP MFA for privileged staff accounts.",
              ),
              divider("tc-div-1"),
              headingBlock(
                "tc-2",
                "02 · BILLING & QUOTAS",
                "Subscriptions, Quotas & Billing",
                "Plans renew automatically on a monthly or annual cycle in BDT or USD. Each tier enforces product, blog, and capability quotas as summarized below:",
              ),
              {
                id: "tc-2-table",
                type: "data_table",
                props: {
                  tableCsv: [
                    "Plan Tier | Rate (BDT) | Catalog & Blog Quota | Included Capabilities",
                    "Starter | ৳1,990/mo | 50 products · 10 blogs | COD · Free subdomain",
                    "Growth | ৳4,990/mo | 100 products · 50 blogs | Custom domain · bKash/Nagad/Cards · EN/BN · Affiliates",
                    "Enterprise Pro | ৳9,990/mo | Unlimited | Multi-currency · B2B wholesale · ERP webhooks & API",
                  ].join("\n"),
                },
              },
              divider("tc-div-2"),
              headingBlock(
                "tc-3",
                "03 · DOMAINS",
                "Custom Domains & Automated SSL",
                "When connecting a custom domain, you warrant that you control the domain's DNS zone and authorize Voryntis to issue on-demand TLS certificates and configure 301 canonical redirects from your platform subdomain.",
              ),
              divider("tc-div-3"),
              headingBlock(
                "tc-4",
                "04 · ACCEPTABLE USE",
                "Acceptable Use & Store Suspension",
                "Merchants may not sell counterfeit goods, regulated contraband, or engage in affiliate/referral fraud. Voryntis reserves the right via the Super Admin console to throttle API keys or suspend storefronts that violate applicable commerce laws or abuse platform infrastructure.",
              ),
              divider("tc-div-4"),
              headingBlock(
                "tc-5",
                "05 · OWNERSHIP",
                "Intellectual Property & AI-Assisted Content",
                "You retain full ownership of your product photography, brand marks, and storefront copy, including articles drafted with our built-in AI blog generator. Voryntis retains all rights to the underlying visual builder, CMS block engine, and platform APIs.",
              ),
              divider("tc-div-5"),
              headingBlock(
                "tc-6",
                "06 · LIABILITY",
                "Limitation of Liability & Service Availability",
                "Voryntis targets 99.9% storefront uptime across all multi-tenant nodes. To the maximum extent permitted by law, Voryntis is not liable for indirect lost profits, third-party payment gateway outages, or merchant fulfillment disputes, and aggregate liability is capped at fees paid in the preceding 12 months.",
              ),
              divider("tc-div-6"),
              headingBlock(
                "tc-7",
                "07 · NOTICES",
                "Governing Law & Legal Notices",
                "These terms are governed by applicable commercial law in your billing jurisdiction. Legal notices may be sent to legal@voryntis.com.",
              ),
            ],
          },
        ],
      },
    ],
  },
];

export const HOME_PAGE_BLOCKS = [
  {
    id: "home-hero",
    type: "hero_v",
    props: {
      variant: "editorial",
      eyebrow: "CURATED COLLECTION",
      heading: "Crafted for Everyday Living",
      subheading:
        "Explore timeless essentials, thoughtfully designed and built to last—delivered across Bangladesh and beyond.",
      primaryCtaLabel: "Shop All Products",
      primaryCtaHref: "/products",
      secondaryCtaLabel: "About Us",
      secondaryCtaHref: "/about",
      align: "left",
      showNav: false,
    },
  },
  {
    id: "home-featured-sec",
    type: "section",
    props: { background: "none", padding: "lg", maxWidth: "normal", align: "center", gap: "md" },
    children: [
      headingBlock(
        "home-featured-head",
        "CATALOG",
        "Featured Arrivals",
        "Handpicked pieces from our latest release.",
        "medium",
      ),
      {
        id: "home-featured-grid",
        type: "product_grid",
        props: { source: "collection", ref: "bestsellers", cardStyle: "default", columns: 4, rows: 1, limit: 4 },
      },
    ],
  },
  {
    id: "home-pillars-sec",
    type: "section",
    props: {
      background: "custom",
      bgColor: "#F2ECE4",
      padding: "lg",
      maxWidth: "normal",
      align: "center",
      gap: "md",
    },
    children: [
      {
        id: "home-pillars-cols",
        type: "columns",
        props: { gap: "md", ratio: "equal", align: "top", stackOnMobile: true, reverseOnMobile: false },
        children: [
          {
            id: "home-pillar-1",
            type: "column",
            props: {
              gap: "sm",
              align: "left",
              background: "custom",
              bgColor: "#FFFFFF",
              padding: "md",
              borderStyle: "solid",
              borderWidth: 1,
              borderColor: "#E6DFD5",
              radius: "md",
            },
            children: [
              headingBlock("home-p1-h", "01 · QUALITY", "Small-Batch Craft", "Carefully sourced materials with strict quality checks."),
            ],
          },
          {
            id: "home-pillar-2",
            type: "column",
            props: {
              gap: "sm",
              align: "left",
              background: "custom",
              bgColor: "#FFFFFF",
              padding: "md",
              borderStyle: "solid",
              borderWidth: 1,
              borderColor: "#E6DFD5",
              radius: "md",
            },
            children: [
              headingBlock("home-p2-h", "02 · PAYMENTS", "Flexible Checkout", "Pay securely via bKash, Nagad, cards, or Cash on Delivery."),
            ],
          },
          {
            id: "home-pillar-3",
            type: "column",
            props: {
              gap: "sm",
              align: "left",
              background: "custom",
              bgColor: "#FFFFFF",
              padding: "md",
              borderStyle: "solid",
              borderWidth: 1,
              borderColor: "#E6DFD5",
              radius: "md",
            },
            children: [
              headingBlock("home-p3-h", "03 · SUPPORT", "Fast Nationwide Delivery", "Tracked shipping and responsive customer care."),
            ],
          },
        ],
      },
    ],
  },
  {
    id: "home-newsletter",
    type: "newsletter",
    props: { revealOnClick: false },
  },
];

export const PRODUCTS_PAGE_BLOCKS = [
  {
    id: "products-intro-sec",
    type: "section",
    props: {
      background: "custom",
      bgColor: "#F2ECE4",
      padding: "md",
      maxWidth: "normal",
      align: "center",
      gap: "sm",
    },
    children: [
      headingBlock(
        "products-intro-head",
        "CATALOG",
        "All Products",
        "Browse our complete catalog. Filter by category, collection, or price below.",
        "medium",
      ),
    ],
  },
];

export const ABOUT_US_PAGE_BLOCKS = [
  {
    id: "about-hero-sec",
    type: "section",
    props: { background: "none", padding: "lg", maxWidth: "normal", align: "center", gap: "md" },
    children: [
      {
        id: "about-hero-cols",
        type: "columns",
        props: { gap: "lg", ratio: "60-40", align: "center", stackOnMobile: true, reverseOnMobile: false },
        children: [
          {
            id: "about-hero-left",
            type: "column",
            props: { gap: "md", align: "left", background: "none", padding: "none" },
            children: [
              headingBlock(
                "about-hero-heading",
                "OUR STORY · VORYNTIS",
                "The Future of Commerce Infrastructure",
                "Voryntis is a unified digital commerce platform empowering modern brands to launch, manage, and scale isolated online storefronts with zero engineering overhead.",
                "large",
              ),
              {
                id: "about-hero-cta",
                type: "button",
                props: { label: "Explore Products", href: "/products", variant: "primary", size: "md", align: "left", showArrow: true, radius: "md" },
              },
            ],
          },
          {
            id: "about-hero-right",
            type: "column",
            props: { gap: "sm", align: "center", background: "none", padding: "none" },
            children: [
              {
                id: "about-hero-img",
                type: "image",
                props: { url: "/images/about-saas-banner.jpg", alt: "Voryntis storefront platform", size: "full", align: "center", fit: "cover" },
              },
            ],
          },
        ],
      },
    ],
  },
  {
    id: "about-brand-sec",
    type: "section",
    props: {
      background: "custom",
      bgColor: "#F2ECE4",
      padding: "lg",
      maxWidth: "normal",
      align: "center",
      gap: "md",
    },
    children: [
      headingBlock(
        "about-brand-head",
        "BRAND IDENTITY & MEANING",
        "Voryntis — The Next Evolution of Commerce",
        "Innovation · Scalability · Independence · Intelligence · Simplicity",
        "medium",
      ),
      {
        id: "about-brand-cols",
        type: "columns",
        props: { gap: "md", ratio: "equal", align: "top", stackOnMobile: true, reverseOnMobile: false },
        children: [
          {
            id: "about-brand-vory",
            type: "column",
            props: {
              gap: "sm",
              align: "left",
              background: "custom",
              bgColor: "#FFFFFF",
              padding: "md",
              borderStyle: "solid",
              borderWidth: 1,
              borderColor: "#E6DFD5",
              radius: "md",
            },
            children: [
              headingBlock(
                "about-vory-h",
                "01 · VORY",
                "Forward Movement",
                "Vory evokes forward movement, velocity, and continuous evolution—built for merchants who launch fast and scale without friction.",
              ),
            ],
          },
          {
            id: "about-brand-ntis",
            type: "column",
            props: {
              gap: "sm",
              align: "left",
              background: "custom",
              bgColor: "#FFFFFF",
              padding: "md",
              borderStyle: "solid",
              borderWidth: 1,
              borderColor: "#E6DFD5",
              radius: "md",
            },
            children: [
              headingBlock(
                "about-ntis-h",
                "02 · NTIS",
                "Technical Precision",
                "ntis gives the name a distinctive, sophisticated technology-company character—reflecting reliable multi-tenant architecture underneath.",
              ),
            ],
          },
        ],
      },
    ],
  },
];

export async function seedDefaultLegalPages(tx: Prisma.TransactionClient, tenantId: string) {
  const now = new Date();
  const pages = [
    {
      handle: "home",
      title: "Home",
      blocks: HOME_PAGE_BLOCKS,
    },
    {
      handle: "products",
      title: "Products",
      blocks: PRODUCTS_PAGE_BLOCKS,
    },
    {
      handle: "about-us",
      title: "About Us",
      blocks: ABOUT_US_PAGE_BLOCKS,
    },
    {
      handle: "privacy-policy",
      title: "Privacy Policy",
      blocks: PRIVACY_POLICY_BLOCKS,
    },
    {
      handle: "terms-of-service",
      title: "Terms & Conditions",
      blocks: TERMS_CONDITIONS_BLOCKS,
    },
    {
      handle: "terms-and-conditions",
      title: "Terms & Conditions",
      blocks: TERMS_CONDITIONS_BLOCKS,
    },
  ];

  for (const p of pages) {
    const existing = await tx.page.findUnique({
      where: { tenantId_handle: { tenantId, handle: p.handle } },
      select: { id: true, title: true, blocks: true, publishedVersionId: true },
    });
    if (!existing) {
      const created = await tx.page.create({
        data: {
          tenantId,
          handle: p.handle,
          title: p.title,
          kind: "PAGE",
          status: "ACTIVE",
          publishedAt: now,
          blocks: p.blocks as Prisma.InputJsonValue,
        },
      });
      const version = await tx.pageVersion.create({
        data: {
          tenantId,
          pageId: created.id,
          number: 1,
          title: p.title,
          blocks: p.blocks as Prisma.InputJsonValue,
          seo: {},
          note: "Seeded default page",
          createdById: null,
        },
      });
      await tx.page.update({
        where: { id: created.id },
        data: { publishedVersionId: version.id },
      });
    } else {
      const isLegacySeeded =
        Array.isArray(existing.blocks) &&
        ((existing.blocks.length === 1 &&
          (existing.blocks[0] as { type?: string } | null)?.type === "legal_document") ||
          ((existing.blocks[0] as { id?: string } | null)?.id === "pp-hero-sec" &&
            !JSON.stringify(existing.blocks).includes('"sticky":true')) ||
          ((existing.blocks[0] as { id?: string } | null)?.id === "tc-hero-sec" &&
            !JSON.stringify(existing.blocks).includes('"sticky":true')));

      const nextBlocks = isLegacySeeded ? (p.blocks as Prisma.InputJsonValue) : (existing.blocks as Prisma.InputJsonValue);
      if (isLegacySeeded || !existing.publishedVersionId) {
        const last = await tx.pageVersion.findFirst({
          where: { pageId: existing.id },
          orderBy: { number: "desc" },
          select: { number: true },
        });
        const version = await tx.pageVersion.create({
          data: {
            tenantId,
            pageId: existing.id,
            number: (last?.number ?? 0) + 1,
            title: existing.title || p.title,
            blocks: nextBlocks,
            seo: {},
            note: "Published default page",
            createdById: null,
          },
        });
        await tx.page.update({
          where: { id: existing.id },
          data: {
            status: "ACTIVE",
            publishedAt: now,
            publishedVersionId: version.id,
            ...(isLegacySeeded ? { blocks: nextBlocks } : {}),
          },
        });
      }
    }
  }
}
