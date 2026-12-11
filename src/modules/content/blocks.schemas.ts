import { z } from "zod";

// Page-builder block registry (spec §9.1). Each block = schema + defaults + editor metadata;
// the admin editor builds its forms from the JSON Schema served by /v1/admin/blocks, and
// the storefront renders unknown types as nothing. New blocks register here.

const href = z.string().max(500);
const mediaId = z.string();
const richText = z.unknown();

export type BlockDef = {
  label: string;
  group: "layout" | "content" | "commerce" | "marketing" | "advanced";
  props: z.ZodObject;
  defaults: Record<string, unknown>;
  // container blocks hold child blocks (one per column)
  container?: boolean;
  // only staff with this permission may add the block (custom HTML runs in the storefront)
  permission?: string;
};

export const blockRegistry: Record<string, BlockDef> = {
  hero: {
    label: "Hero",
    group: "content",
    props: z.object({
      style: z
        .enum(["split", "overlay", "centered", "bento", "asymmetric", "architectural", "classic"])
        .default("split")
        .describe(
          "Hero layout: Editorial Split, Full-Bleed Overlay, Tinted Centered, Bento Grid, Asymmetric Spotlight, Architectural 50/50, or Classic.",
        ),
      eyebrow: z.string().max(80).optional().describe("Small uppercase label above the heading (e.g. Autumn / Winter 2026)."),
      badge: z.string().max(60).optional().describe("Optional secondary label on the top-right in Bento style (e.g. Winter 2026)."),
      heading: z.string().max(200),
      subheading: z.string().max(500).optional(),
      imageMediaId: mediaId.optional(),
      showcaseImage2MediaId: mediaId.optional().describe("Optional second image for the Tinted Centered 3-image strip."),
      showcaseImage3MediaId: mediaId.optional().describe("Optional third image for the Tinted Centered 3-image strip."),
      ctaLabel: z.string().max(60).optional(),
      ctaHref: href.optional(),
      ctaBgColor: z.string().max(40).optional().describe("Optional primary button background color (hex, e.g. #4D0F28)."),
      ctaTextColor: z.string().max(40).optional().describe("Optional primary button text color (hex, e.g. #FFFFFF)."),
      secondaryCtaLabel: z.string().max(60).optional().describe("Optional secondary button or link label (Split, Overlay, Asymmetric)."),
      secondaryCtaHref: href.optional().describe("Destination for the secondary button or link."),
      highlights: z
        .array(z.object({ value: z.string().max(40), label: z.string().max(80) }))
        .max(3)
        .optional()
        .describe("Optional stats/specs (2 cards for Bento, up to 3 numbered items for Architectural)."),
      align: z.enum(["left", "center", "right"]).default("center"),
    }),
    defaults: {
      style: "split",
      eyebrow: "Autumn / Winter 2026",
      badge: "Edition No. 08",
      heading: "Objects Shaped by Hand, Built for Quiet Living",
      subheading:
        "Small-batch textiles, wheel-thrown stoneware, and vegetable-tanned leather crafted with independent ateliers.",
      ctaLabel: "Explore Collection",
      ctaHref: "/products",
      secondaryCtaLabel: "Read The Journal →",
      secondaryCtaHref: "/blog",
      highlights: [
        { value: "48", label: "Independent partner workshops" },
        { value: "100%", label: "Natural flax, clay & bridle hide" },
        { value: "Lifetime", label: "Repair & care program" },
      ],
      align: "center",
    },
  },
  // a text column or section: small label, big heading with an optional italic accent line,
  // paragraphs and a button (e.g. the left side of a "text + image" layout)
  heading_text: {
    label: "Heading & text",
    group: "content",
    props: z.object({
      eyebrow: z.string().max(60).optional().describe("Small label above the heading, with a short line before it, e.g. ABOUT US."),
      heading: z.string().max(200).describe("The main heading, e.g. Fewer things,"),
      headingAccent: z.string().max(200).optional().describe("Optional second line of the heading, in italics and the brand colour, e.g. made properly."),
      body: z.string().max(3000).optional().describe("The text under the heading. Leave a blank line between paragraphs."),
      ctaLabel: z.string().max(60).optional().describe("Button text, e.g. Shop the collection. Leave empty for no button."),
      ctaHref: href.optional().describe("Where the button goes: a page on this site (e.g. /collections/bags) or a full web address."),
      ctaStyle: z.enum(["primary", "secondary", "link"]).default("primary").describe("Filled button, outlined button, or a plain text link with an arrow."),
      size: z.enum(["large", "medium"]).default("large").describe("Large for a page's opening statement; medium for sections further down."),
      align: z.enum(["left", "center"]).default("left").describe("Text alignment."),
    }),
    defaults: { heading: "Heading", ctaStyle: "primary", size: "large", align: "left" },
  },
  // A flexible text section built from a list of elements (eyebrow, heading with *accent* words,
  // text, quote, label/value details, button), optionally on a card. Covers story columns, CTA
  // cards and contact cards without a block per piece of text.
  content_stack: {
    label: "Text section",
    group: "content",
    props: z.object({
      elements: z
        .array(
          z.object({
            kind: z.enum(["eyebrow", "heading", "text", "quote", "details", "button"]),
            // eyebrow, heading (*words* in stars are accented; new lines break), text, quote
            text: z.string().max(3000).optional(),
            // HTML tag for heading, text, or eyebrow
            tag: z.enum(["p", "h1", "h2", "h3", "h4"]).optional().describe("HTML tag (p, h1, h2, h3, h4)."),
            // text sizing
            size: z.enum(["xl", "lg", "md", "sm", "xs"]).optional().describe("Text size (xl, lg, md, sm, xs)."),
            // font style and color
            fontStyle: z
              .enum(["default", "serif", "sans", "italic", "mono"])
              .optional()
              .describe("Font style override for this item."),
            color: z.string().max(40).optional().describe("Text color override (hex, e.g. #1F1A17)."),
            // text style: normal, muted, or a small note
            tone: z.enum(["normal", "muted", "note"]).optional(),
            // quote attribution
            author: z.string().max(120).optional(),
            // details: label / value rows, value optionally linked
            rows: z
              .array(z.object({ label: z.string().max(60), value: z.string().max(300), href: href.optional() }))
              .max(12)
              .optional(),
            // button
            label: z.string().max(60).optional(),
            href: href.optional(),
            style: z.enum(["primary", "secondary", "link"]).optional(),
            buttonSize: z.enum(["md", "lg"]).optional(),
          }),
        )
        .max(20)
        .describe("The pieces of the section, top to bottom."),
      background: z
        .enum(["none", "tinted", "light"])
        .default("none")
        .describe("Plain, or a card: tinted (warm colour) or light, both with a fine dashed inner border."),
      align: z.enum(["left", "center", "right"]).default("left").describe("Text alignment."),
      width: z
        .enum(["narrow", "medium", "wide", "full"])
        .default("medium")
        .describe("Section width: narrow (448px), medium (640px), wide (896px), or full."),
      fontStyle: z
        .enum(["default", "serif", "sans", "italic", "mono"])
        .default("default")
        .describe("Section font style."),
      color: z.string().max(40).optional().describe("Section text color (hex, e.g. #1F1A17)."),
    }),
    defaults: {
      background: "none",
      align: "left",
      width: "medium",
      fontStyle: "default",
      elements: [
        { kind: "eyebrow", text: "About us" },
        { kind: "heading", text: "Fewer things,\n*made properly.*", size: "xl" },
        { kind: "text", text: "Tell your story here: who you are, what you make and why it's worth buying.", tone: "muted" },
        { kind: "button", label: "Shop the collection", href: "/products", style: "primary", buttonSize: "md" },
      ],
    },
    container: true,
  },
  rich_text: { label: "Rich text", group: "content", props: z.object({ document: richText }), defaults: { document: null } },
  image: {
    label: "Image",
    group: "content",
    props: z.object({
      mediaId: mediaId.optional().describe("The image. Until one is chosen, a placeholder drawing is shown if a shape is set."),
      alt: z.string().max(300).optional().describe("Describes the image for screen readers and search engines."),
      href: href.optional().describe("Optional: make the image a link."),
      caption: z.string().max(300).optional().describe("Optional short text shown with the image."),
      shape: z
        .enum(["original", "portrait", "square", "landscape"])
        .default("original")
        .describe("Crop the image to a shape: original keeps it as uploaded; portrait is tall (4:5), landscape wide (16:9)."),
      size: z
        .enum(["full", "lg", "md", "sm", "xs"])
        .default("full")
        .describe("Display width preset (full = 100%, lg = 480px, md = 360px, sm = 240px, xs = 160px)."),
      maxWidth: z.number().int().min(40).max(2000).optional().describe("Optional exact max width in px (overrides Size preset)."),
      align: z.enum(["left", "center", "right"]).default("left").describe("Horizontal alignment when narrower than its container."),
      fit: z.enum(["cover", "contain"]).default("cover").describe("Cover crops to fill the shape; contain shows the whole image."),
      captionStyle: z.enum(["below", "overlay"]).default("below").describe("Show the caption under the image, or small on the image (bottom left)."),
    }),
    defaults: { shape: "original", size: "full", align: "left", fit: "cover", captionStyle: "below" },
  },
  video: {
    label: "Video",
    group: "content",
    props: z.object({ url: z.url(), posterMediaId: mediaId.optional(), autoplay: z.boolean().default(false), loop: z.boolean().default(false) }),
    defaults: { autoplay: false, loop: false },
  },
  carousel: {
    label: "Carousel",
    group: "content",
    // Two motions × two kinds of content:
    //   motion "swipe": arrow buttons, swipe on touch, drag with the mouse;
    //   motion "scroll": on large screens the section pins and the slides move sideways as the
    //   page scrolls (like the home page's story); phones get a swipeable row.
    //   content "slides": image cards with heading, text and link; "products": product cards
    //   from a category, collection, product type or a hand-picked list.
    props: z
      .object({
        title: z.string().max(200).optional(),
        subtitle: z.string().max(300).optional(),
        motion: z.enum(["swipe", "scroll"]).default("swipe"),
        content: z.enum(["slides", "products"]).default("slides"),
        slides: z
          .array(
            z.object({
              mediaId,
              heading: z.string().max(200).optional(),
              body: z.string().max(600).optional().describe("A few lines under the heading."),
              href: href.optional(),
              linkLabel: z.string().max(60).optional().describe("Link text, e.g. Read more. Leave empty to make the whole card the link."),
            }),
          )
          .max(12)
          .default([]),
        source: z.enum(["category", "collection", "product_type", "products"]).default("category"),
        // category / collection / product type handle
        ref: z.string().max(200).optional(),
        productIds: z.array(z.string()).max(24).optional(),
        limit: z.number().int().min(2).max(24).default(8),
        autoplaySeconds: z.number().int().min(0).max(30).default(0),
      })
      .superRefine((p, ctx) => {
        if (p.content === "slides" && p.slides.length === 0)
          ctx.addIssue({ code: "custom", path: ["slides"], message: "Add at least one slide" });
      }),
    defaults: { motion: "swipe", content: "slides", slides: [], source: "category", limit: 8, autoplaySeconds: 0 },
  },
  product_grid: {
    label: "Product grid",
    group: "commerce",
    props: z.object({
      title: z.string().max(200).optional(),
      subtitle: z.string().max(300).optional().describe("A short line under the title."),
      source: z.enum(["collection", "category", "products"]),
      cardStyle: z
        .enum(["default", "editorial", "framed", "merchandising", "quick_select", "tinted_pill", "overlay"])
        .default("default")
        .describe("Product card design: Storefront Default, Classic Editorial, Atelier Framed, Merchandising + Swatches, Quick-Action, Tinted + Pill, or Image Overlay."),
      // the collection or category handle (source collection / category)
      ref: z.string().max(200).optional(),
      productIds: z.array(z.string()).max(48).optional(),
      // Layout: products per row on large screens (phones show 2, tablets up to 3) and how many
      // rows; together they set how many products show. Older blocks without them use `limit`.
      columns: z.number().int().min(2).max(6).optional(),
      rows: z.number().int().min(1).max(8).optional(),
      limit: z.number().int().min(1).max(48).default(8),
    }),
    defaults: { source: "collection", cardStyle: "default", columns: 4, rows: 2, limit: 8 },
  },
  blog_grid: {
    label: "Blog grid",
    group: "content",
    props: z.object({
      title: z.string().max(200).optional(),
      subtitle: z.string().max(300).optional().describe("A short line under the title."),
      source: z
        .enum(["latest", "category", "all"])
        .default("latest")
        .describe("Latest posts, posts from a specific category, or all posts."),
      cardStyle: z
        .enum(["editorial", "tinted", "frameless", "overlay", "typographic", "headline_first"])
        .default("editorial")
        .describe("Card design: Classic Editorial, Tinted Digest, Frameless, Image Overlay, Typographic (no image), or Headline-First."),
      category: z.string().max(80).optional().describe("Category name when Source is 'category'."),
      columns: z
        .number()
        .int()
        .min(1)
        .max(4)
        .default(3)
        .describe("How many blog cards per row on desktop (1 to 4)."),
      rows: z
        .number()
        .int()
        .min(1)
        .max(8)
        .default(1)
        .describe("How many rows to show (columns × rows = total posts)."),
      showExcerpt: z.boolean().default(true),
      showDate: z.boolean().default(true),
      showAuthor: z.boolean().default(true),
      showCategory: z.boolean().default(true),
      showReadMore: z.boolean().default(true),
      showViewAll: z.boolean().default(true).describe("Show a 'View all' link to the blog page."),
      titleColor: z.string().max(40).optional().describe("Section heading color (hex, e.g. #1F1A17)."),
      cardTitleColor: z.string().max(40).optional().describe("Blog card title color (hex). Leave empty for the card style default."),
      cardTitleSize: z.enum(["sm", "md", "lg"]).default("md").describe("Card title font size (sm=18px, md=22px, lg=26px)."),
    }),
    defaults: {
      title: "From our blog",
      source: "latest",
      cardStyle: "editorial",
      columns: 3,
      rows: 1,
      showExcerpt: true,
      showDate: true,
      showAuthor: true,
      showCategory: true,
      showReadMore: true,
      showViewAll: true,
      cardTitleSize: "md",
    },
  },
  collection_list: {
    label: "Collection list",
    group: "commerce",
    props: z.object({ title: z.string().max(200).optional(), collectionHandles: z.array(z.string()).min(1).max(12) }),
    defaults: { collectionHandles: [] },
  },
  // Product recommendations (spec §6.2) on a CMS page: what's selling now (shared, cached), or the
  // shopper's recently viewed pieces (kept in their browser, rendered there). Product-specific
  // placements need a product and live on the product page and bag instead.
  recommendations: {
    label: "Recommendations",
    group: "commerce",
    props: z.object({
      title: z.string().max(200).optional(),
      placement: z.enum(["trending", "recently_viewed"]),
      limit: z.number().int().min(1).max(24).default(8),
    }),
    defaults: { placement: "trending", limit: 8 },
  },
  testimonial: {
    label: "Testimonials",
    group: "marketing",
    props: z.object({
      style: z
        .enum(["editorial", "centered", "burgundy", "classic"])
        .default("editorial")
        .describe("Card style: Classic Editorial, Centered Tinted, Deep Burgundy, or Classic."),
      columns: z.number().int().min(1).max(3).default(3).describe("Cards per row on desktop (1 to 3)."),
      items: z
        .array(
          z.object({
            quote: z.string().max(1000),
            author: z.string().max(100),
            role: z.string().max(120).optional().describe("Subtitle under author (e.g. Verified · Kyoto Linen Throw)."),
            badge: z.string().max(60).optional().describe("Top pill label for Deep Burgundy style (e.g. Collector Note)."),
            rating: z.number().int().min(1).max(5).optional(),
            avatarMediaId: mediaId.optional().describe("Optional customer avatar photo."),
          }),
        )
        .min(1)
        .max(12),
    }),
    defaults: {
      style: "editorial",
      columns: 3,
      items: [
        {
          quote:
            "The weight and drape of the Belgian linen throw transformed our living room immediately. Even the cotton-rag unboxing felt considered.",
          author: "Sophie Laurent",
          role: "Verified · Kyoto Linen Throw",
          badge: "Verified Buyer",
          rating: 5,
        },
        {
          quote:
            "We specify Premium EC stoneware across our residential projects—the matte mineral glaze ages gracefully with daily use.",
          author: "Kenji Takahashi",
          role: "Principal Architect · Tokyo",
          badge: "Trade Partner",
          rating: 5,
        },
        {
          quote:
            "After two years of travel, my Tuscan bridle tote has developed a rich patina that only handmade vegetable-tanned leather achieves.",
          author: "Camille Moreau",
          role: "Creative Director · Paris",
          badge: "Collector Note",
          rating: 5,
        },
      ],
    },
    container: true,
  },
  countdown: {
    label: "Countdown",
    group: "marketing",
    props: z.object({
      style: z
        .enum(["boxed", "tinted", "burgundy", "arc_rings", "dotted_rings", "classic"])
        .default("boxed")
        .describe(
          "Visual style: Boxed Tiles, Minimalist Tinted, Deep Burgundy, Circular Arc Rings, Dotted Ring Dial, or Classic.",
        ),
      eyebrow: z.string().max(80).optional().describe("Small uppercase label above the heading (e.g. Atelier Release)."),
      heading: z.string().max(200),
      endsAt: z.iso.datetime(),
      ctaLabel: z.string().max(60).optional().describe("Optional button or link label (e.g. Notify Me, Shop Archive →)."),
      ctaHref: href.optional().describe("Optional destination URL for the button or link."),
      hideWhenDone: z.boolean().default(true),
    }),
    defaults: {
      style: "boxed",
      eyebrow: "Atelier Release",
      heading: "Autumn Linen Capsule",
      endsAt: "2027-01-01T00:00:00.000Z",
      ctaLabel: "Notify Me",
      ctaHref: "/products",
      hideWhenDone: false,
    },
  },
  newsletter: {
    label: "Newsletter sign-up",
    group: "marketing",
    props: z.object({
      heading: z.string().max(200).describe("e.g. Join the workshop letter"),
      body: z.string().max(500).optional().describe("A line or two on what subscribers get and how often."),
      buttonLabel: z.string().max(40).default("Subscribe").describe("The button that opens the email field (or sends the form if the field is always shown)."),
      submitLabel: z.string().max(40).default("Submit").describe("The button next to the email field."),
      style: z.enum(["band", "plain"]).default("band").describe("Band: a full-width strip in the brand colour, centred. Plain: on the page background."),
      revealOnClick: z.boolean().default(true).describe("Show the email field only after the Subscribe button is clicked. Off: show it straight away."),
    }),
    defaults: { heading: "Join our list", buttonLabel: "Subscribe", submitLabel: "Submit", style: "band", revealOnClick: true },
  },
  tabs: {
    label: "Tabs",
    group: "layout",
    props: z.object({
      style: z
        .enum(["underline", "pill", "classic"])
        .default("underline")
        .describe("Tab style: Editorial Underline, Segmented Pill, or Classic."),
      items: z
        .array(
          z.object({
            title: z.string().max(100),
            heading: z.string().max(160).optional().describe("Optional heading shown inside the tab panel."),
            content: richText,
          }),
        )
        .min(1)
        .max(10),
    }),
    defaults: {
      style: "underline",
      items: [
        {
          title: "Overview",
          heading: "Kyoto Loom Linen Throw",
          content:
            "Woven on vintage shuttle looms in small seasonal runs, this generously proportioned throw brings quiet texture and breathable warmth to beds and living spaces.",
        },
        {
          title: "Materials",
          heading: "100% Unbleached Belgian Flax",
          content:
            "Spun from long-staple Courtrai flax without optical brighteners, finished with a stonewash bath for an immediate lived-in drape.",
        },
        {
          title: "Care & Origin",
          heading: "Gentle Cold Wash & Line Dry",
          content:
            "Machine wash cold with mild liquid soap and dry in shade. Each wash softens the weave without weakening the natural flax fiber.",
        },
      ],
    },
    container: true,
  },
  accordion: {
    label: "Accordion",
    group: "layout",
    props: z.object({
      title: z.string().max(200).optional(),
      style: z
        .enum(["hairline", "outlined", "filled"])
        .default("hairline")
        .describe("Visual style: Minimalist Hairline, Carded Separated, or Tinted Numbered."),
      items: z
        .array(z.object({ title: z.string().max(200), content: richText }))
        .min(1)
        .max(50),
      allowMultiple: z.boolean().default(false),
    }),
    defaults: {
      title: "Frequently Asked Questions",
      style: "hairline",
      allowMultiple: false,
      items: [
        {
          title: "Materials & Provenance",
          content:
            "Every textile is woven from unbleached Belgian flax and finished in small batches without synthetic softeners.",
        },
        {
          title: "Care & Washing Guide",
          content:
            "Machine wash cold on a gentle cycle with mild detergent, then line dry in shade to preserve natural fibers.",
        },
        {
          title: "Shipping & Returns",
          content:
            "Complimentary worldwide courier delivery on orders over $250, with 30-day returns in original packaging.",
        },
      ],
    },
    container: true,
  },
  columns: {
    label: "Columns",
    group: "layout",
    props: z.object({
      gap: z.enum(["none", "sm", "md", "lg"]).default("md"),
      // with exactly two columns: their widths on wider screens (first-second)
      ratio: z
        .enum(["equal", "60-40", "40-60", "67-33", "33-67"])
        .default("equal")
        .describe("Widths of two columns on tablet and desktop, first then second (percent). Equal for three or more."),
      // vertical alignment of the columns against each other
      align: z.enum(["top", "center", "bottom"]).default("top").describe("Line the columns up at the top, middle or bottom."),
      stackOnMobile: z.boolean().default(true).describe("On phones, put the columns under each other."),
      // when stacked on phones, show the last column first (e.g. image above text)
      reverseOnMobile: z.boolean().default(false).describe("When stacked on phones, show the last column first (e.g. the image above the text)."),
      background: z.enum(["none", "tinted", "light", "custom"]).default("none"),
      bgColor: z.string().max(40).optional().describe("Custom columns background color (hex, e.g. #FAF7F2)."),
      padding: z.enum(["none", "sm", "md", "lg"]).default("none"),
      borderStyle: z
        .enum(["none", "solid", "dashed", "dotted"])
        .default("none")
        .describe("Border around the columns row; choose 'none' to remove."),
      borderWidth: z.number().int().min(0).max(12).default(1).describe("Border thickness in px."),
      borderColor: z.string().max(40).optional().describe("Border color (hex, e.g. #E6DFD5)."),
      radius: z.enum(["none", "sm", "md", "lg"]).default("md").describe("Corner radius of the columns row."),
    }),
    defaults: {
      gap: "md",
      ratio: "equal",
      align: "top",
      stackOnMobile: true,
      reverseOnMobile: false,
      background: "none",
      padding: "none",
      borderStyle: "none",
      borderWidth: 1,
      radius: "md",
    },
    container: true,
  },
  section: {
    label: "Section",
    group: "layout",
    props: z.object({
      background: z.enum(["none", "tinted", "light", "dark", "custom"]).default("none"),
      bgColor: z.string().max(40).optional().describe("Custom section background color (hex, e.g. #3B281C)."),
      textColor: z.string().max(40).optional().describe("Custom text color inside this section (hex, e.g. #F6E1CE)."),
      padding: z.enum(["none", "sm", "md", "lg"]).default("md"),
      maxWidth: z.enum(["normal", "wide", "full"]).default("normal"),
      contentWidth: z
        .number()
        .int()
        .min(10)
        .max(1600)
        .optional()
        .describe("Custom inner content width (10–100% or 320–1600px). Overrides Max width when set."),
      contentWidthUnit: z.enum(["px", "%"]).default("px").describe("Unit for Content width (px or %)."),
      align: z
        .enum(["left", "center", "right"])
        .default("center")
        .describe("Horizontal placement of the section content when narrowed."),
      gap: z.enum(["none", "sm", "md", "lg"]).default("md"),
    }),
    defaults: { background: "none", padding: "md", maxWidth: "normal", contentWidthUnit: "px", align: "center", gap: "md" },
    container: true,
  },
  column: {
    label: "Column",
    group: "layout",
    props: z.object({
      eyebrow: z
        .string()
        .max(80)
        .optional()
        .describe("Optional small label at the top of the column (e.g. Column 1). Clear to remove."),
      gap: z.enum(["none", "sm", "md", "lg"]).default("sm"),
      align: z.enum(["left", "center", "right"]).default("left"),
      background: z.enum(["none", "tinted", "light", "custom"]).default("none"),
      bgColor: z.string().max(40).optional().describe("Custom column background color (hex, e.g. #FAF7F2)."),
      textColor: z.string().max(40).optional().describe("Custom text color inside this column (hex, e.g. #FFFFFF)."),
      padding: z.enum(["none", "sm", "md", "lg"]).default("none"),
      borderStyle: z
        .enum(["none", "solid", "dashed", "dotted"])
        .default("none")
        .describe("Border around the column; choose 'none' to remove."),
      borderWidth: z.number().int().min(0).max(12).default(1).describe("Border thickness in px."),
      borderColor: z.string().max(40).optional().describe("Border color (hex, e.g. #E6DFD5)."),
      radius: z.enum(["none", "sm", "md", "lg"]).default("md").describe("Corner radius of the column."),
      sticky: z
        .boolean()
        .default(false)
        .describe("Pin this column to the viewport while scrolling (for sidebars & table of contents)."),
    }),
    defaults: {
      gap: "sm",
      align: "left",
      background: "none",
      padding: "none",
      borderStyle: "none",
      borderWidth: 1,
      radius: "md",
      sticky: false,
    },
    container: true,
  },
  button: {
    label: "Button / Link",
    group: "content",
    props: z.object({
      label: z.string().max(60).default("Click Here"),
      href: href.default("/products"),
      variant: z
        .enum(["primary", "secondary", "tonal", "ghost", "pill", "underline", "charcoal", "custom"])
        .default("primary")
        .describe("Preset button style, or 'custom' to build from your own colors and borders."),
      size: z.enum(["sm", "md", "lg"]).default("md"),
      align: z.enum(["left", "center", "right"]).default("left"),
      showArrow: z.boolean().default(true).describe("Show trailing → arrow."),
      radius: z
        .enum(["none", "sm", "md", "lg", "full", "custom"])
        .default("md")
        .describe("Corner radius preset (none=0, sm=4px, md=8px, lg=16px, full=pill, custom=px below)."),
      customRadiusPx: z.number().int().min(0).max(999).optional().describe("Exact corner radius in px (used when Radius is 'custom')."),
      bgColor: z.string().max(40).optional().describe("Background color (hex, e.g. #4D0F28)."),
      textColor: z.string().max(40).optional().describe("Text color (hex, e.g. #FFFFFF)."),
      hoverBgColor: z.string().max(40).optional().describe("Hover background color (hex, e.g. #3D021C)."),
      hoverTextColor: z.string().max(40).optional().describe("Hover text color (hex)."),
      borderWidth: z.number().int().min(0).max(12).optional().describe("Border thickness in px (e.g. 1 or 2)."),
      borderStyle: z.enum(["solid", "dashed", "none"]).default("solid"),
      borderColor: z.string().max(40).optional().describe("Border color (hex, e.g. #E6DFD5)."),
      hoverBorderColor: z.string().max(40).optional().describe("Hover border color (hex, e.g. #4D0F28)."),
    }),
    defaults: {
      label: "Click Here",
      href: "/products",
      variant: "primary",
      size: "md",
      align: "left",
      showArrow: true,
      radius: "md",
      borderStyle: "solid",
    },
  },
  spacer: { label: "Spacer", group: "layout", props: z.object({ size: z.enum(["sm", "md", "lg", "xl"]).default("md") }), defaults: { size: "md" } },
  divider: {
    label: "Divider / Line",
    group: "layout",
    props: z.object({
      style: z.enum(["solid", "dashed", "dotted"]).default("solid"),
      thickness: z.number().int().min(1).max(12).default(1).describe("Line thickness in px (1–12)."),
      width: z.enum(["100%", "75%", "50%", "25%"]).default("100%"),
      align: z.enum(["left", "center", "right"]).default("center"),
      color: z.string().max(40).optional().describe("Line color (hex, e.g. #E6DFD5)."),
      spacing: z.enum(["none", "sm", "md", "lg"]).default("md").describe("Vertical spacing above and below the line."),
    }),
    defaults: { style: "solid", thickness: 1, width: "100%", align: "center", spacing: "md" },
  },
  section_ref: {
    label: "Global section",
    group: "layout",
    props: z.object({ sectionHandle: z.string().min(1) }),
    defaults: {},
  },
  before_after: {
    label: "Before / After Slider",
    group: "content",
    props: z.object({
      eyebrow: z.string().max(60).optional(),
      heading: z.string().max(200).default("Show the"),
      headingAccent: z.string().max(200).default("difference."),
      description: z.string().max(1000).optional(),
      primaryCtaLabel: z.string().max(60).default("Drag to compare"),
      secondaryCtaLabel: z.string().max(60).default("Copy the prompt"),
      initialSplit: z.number().min(0).max(100).default(50),
      dataStart: z.union([z.number(), z.string()]).optional(),
      beforeLabel: z.string().max(40).default("BEFORE"),
      afterLabel: z.string().max(40).default("AFTER"),
      caption: z.string().max(200).default("COLOR GRADE · DUSK → NIGHT"),
      beforeImageMediaId: mediaId.optional(),
      afterImageMediaId: mediaId.optional(),
      beforeImageUrl: href.optional(),
      afterImageUrl: href.optional(),
      beforeAlt: z.string().max(200).optional(),
      afterAlt: z.string().max(200).optional(),
    }),
    defaults: {
      heading: "Show the",
      headingAccent: "difference.",
      beforeLabel: "BEFORE",
      afterLabel: "AFTER",
      caption: "COLOR GRADE · DUSK → NIGHT",
      initialSplit: 50,
      primaryCtaLabel: "Drag to compare",
      secondaryCtaLabel: "Copy the prompt",
    },
  },
  customer_logos: {
    label: "Customer Logos",
    group: "marketing",
    props: z.object({
      kicker: z
        .string()
        .max(200)
        .default("Trusted by over 2,500+ modern teams and ateliers worldwide")
        .describe("Short centered kicker line naming social-proof intent"),
      subline: z
        .string()
        .max(300)
        .optional()
        .describe("Optional small sub-line directly beneath the kicker on its own centered row"),
      logos: z
        .array(
          z.object({
            id: z.string().max(60).optional(),
            name: z.string().max(100),
            imageMediaId: mediaId.optional(),
            imageUrl: href.optional(),
            href: href.optional(),
          }),
        )
        .max(12)
        .optional()
        .describe("List of partner marks. Defaults to six curated vector marks."),
    }),
    defaults: {
      kicker: "Trusted by over 2,500+ modern teams and ateliers worldwide",
    },
  },
  video_hero: {
    label: "Video Hero",
    group: "content",
    props: z.object({
      videoUrl: href.optional().describe("Autoplaying, looping MP4 or webm video link"),
      posterMediaId: mediaId.optional().describe("Fallback poster image media ID"),
      posterImageUrl: href.optional().describe("Fallback poster image URL"),
      heading: z.string().max(200).default("Built for a lifetime of journeys."),
      subheading: z
        .string()
        .max(1000)
        .default(
          "Every bag, briefcase, and wallet is handcrafted by master artisans in small batches from full-grain vegetable-tanned leather.",
        ),
      primaryCtaLabel: z.string().max(60).default("Shop the Collection"),
      primaryCtaHref: href.default("/products"),
      secondaryCtaLabel: z.string().max(60).default("Explore Our Craft"),
      secondaryCtaHref: href.default("/pages/our-craft"),
      align: z.enum(["left", "center"]).default("left"),
      brandName: z.string().max(60).optional(),
      showNav: z.boolean().default(true),
    }),
    defaults: {
      heading: "Built for a lifetime of journeys.",
      subheading:
        "Every bag, briefcase, and wallet is handcrafted by master artisans in small batches from full-grain vegetable-tanned leather.",
      primaryCtaLabel: "Shop the Collection",
      primaryCtaHref: "/products",
      secondaryCtaLabel: "Explore Our Craft",
      secondaryCtaHref: "/pages/our-craft",
      align: "left",
      showNav: true,
    },
  },
  legal_document: {
    label: "Legal Document",
    group: "content",
    props: z.object({
      heroTheme: z
        .enum(["light", "dark"])
        .default("light")
        .describe("Light tinted header (Privacy Policy) or dark tobacco header (Terms & Conditions)."),
      eyebrow: z.string().max(80).default("TRUST & DATA GOVERNANCE"),
      title: z.string().max(120).default("Privacy Policy"),
      subtitle: z.string().max(500).optional(),
      docBadge: z.string().max(60).optional().describe("Small document badge, e.g. DOC · PRIVACY v2.4"),
      effectiveDate: z.string().max(60).optional().describe("e.g. Effective Dec 10, 2026"),
      calloutTitle: z.string().max(100).optional().describe("Right-side highlight card title."),
      calloutBody: z.string().max(400).optional().describe("Right-side highlight card description."),
      tocHeading: z.string().max(80).default("TABLE OF CONTENTS"),
      sidebarCardTheme: z.enum(["accent", "primary"]).default("accent"),
      sidebarEyebrow: z.string().max(80).optional(),
      sidebarText: z.string().max(300).optional(),
      sidebarEmail: z.string().max(120).optional(),
      sections: z
        .array(
          z.object({
            tag: z.string().max(60).optional().describe("e.g. 01 · COLLECTION"),
            title: z.string().min(1).max(160),
            body: z.string().max(4000).describe("Paragraphs separated by blank lines; prefix lines with '- ' for bullets."),
            tableCsv: z
              .string()
              .max(4000)
              .optional()
              .describe("Optional table: one row per line, columns separated by | (first row = header)."),
          }),
        )
        .min(1)
        .max(30),
    }),
    defaults: {
      heroTheme: "light",
      eyebrow: "TRUST & DATA GOVERNANCE",
      title: "Privacy Policy",
      subtitle: "How we collect, protect, and manage customer and storefront data.",
      docBadge: "DOC · PRIVACY v2.4",
      effectiveDate: "Effective Dec 10, 2026",
      calloutTitle: "Tenant Isolation Guarantee",
      calloutBody: "Every merchant storefront operates with logically isolated catalog, order, and CRM records.",
      tocHeading: "TABLE OF CONTENTS",
      sidebarCardTheme: "accent",
      sidebarEyebrow: "PRIVACY DESK",
      sidebarText: "Need a Data Processing Addendum (DPA) or data export request?",
      sidebarEmail: "privacy@voryntis.com",
      sections: [
        {
          tag: "01 · COLLECTION",
          title: "Information We Collect",
          body: "We collect the details you provide when creating an account, placing an order, or contacting support.",
        },
      ],
    },
  },
  table_of_contents: {
    label: "Table of Contents",
    group: "content",
    props: z.object({
      heading: z.string().max(80).default("TABLE OF CONTENTS"),
      items: z
        .array(
          z.object({
            label: z.string().min(1).max(160),
            anchor: z.string().max(80).optional().describe("Optional anchor link (e.g. #sec-1)."),
          }),
        )
        .min(1)
        .max(30),
    }),
    defaults: {
      heading: "TABLE OF CONTENTS",
      items: [
        { label: "Information We Collect", anchor: "#sec-1" },
        { label: "Data & Security", anchor: "#sec-2" },
        { label: "Contact", anchor: "#sec-3" },
      ],
    },
  },
  data_table: {
    label: "Data Table",
    group: "content",
    props: z.object({
      caption: z.string().max(160).optional().describe("Optional small caption above the table."),
      tableCsv: z
        .string()
        .max(6000)
        .default("Column 1 | Column 2\nRow 1 | Value 1\nRow 2 | Value 2")
        .describe("One row per line, columns separated by | (first row = table header)."),
    }),
    defaults: {
      tableCsv: "Data Category | Retention Window | Deletion Method\nStorefront & Catalog | Active + 30 days | Automated purge",
    },
  },
  custom_html: {
    label: "Custom HTML",
    group: "advanced",
    props: z.object({ html: z.string().max(50_000) }),
    defaults: { html: "" },
    permission: "content.html.write",
  },
};

// Per-block settings shared by every type: responsive visibility, audience, schedule.
export const blockSettings = z
  .object({
    hideOn: z.array(z.enum(["mobile", "tablet", "desktop"])).optional(),
    audience: z
      .object({
        segmentIds: z.array(z.string()).optional(),
        markets: z.array(z.string()).optional(),
        loggedIn: z.boolean().optional(),
        newVisitors: z.boolean().optional(),
      })
      .optional(),
    schedule: z.object({ startsAt: z.iso.datetime().optional(), endsAt: z.iso.datetime().optional() }).optional(),
    // A/B test any section (spec §5.1): render only for visitors in this variant
    experiment: z.object({ key: z.string(), variant: z.string() }).optional(),
    // 1-based tab number when a block is nested inside a Tabs container
    tabIndex: z.number().int().min(1).max(10).optional(),
  })
  .default({});

export type Block = { id?: string; type: string; props: Record<string, unknown>; settings?: z.infer<typeof blockSettings>; children?: Block[] };

const blockShape: z.ZodType<Block> = z.lazy(() =>
  z.object({
    id: z.string().max(60).optional(),
    type: z.string(),
    props: z.record(z.string(), z.unknown()).default({}),
    settings: blockSettings.optional(),
    children: z.array(blockShape).max(6).optional(),
  }),
) as z.ZodType<Block>;

export const blockTree = z.array(blockShape).max(200);

// Validates every block against its registered schema; returns the normalized tree (defaults
// filled) plus the permissions it needs, and errors keyed by path.
export function validateBlocks(blocks: Block[], path = "blocks"): { blocks: Block[]; errors: Record<string, string>; permissions: Set<string> } {
  const errors: Record<string, string> = {};
  const permissions = new Set<string>();
  const out = blocks.map((b, i) => {
    const at = `${path}[${i}]`;
    const def = blockRegistry[b.type];
    if (!def) {
      errors[at] = `unknown block type ${b.type}`;
      return b;
    }
    if (def.permission) permissions.add(def.permission);
    const props = def.props.safeParse({ ...def.defaults, ...b.props });
    if (!props.success) errors[`${at}.props`] = props.error.issues.map((x) => `${x.path.join(".")}: ${x.message}`).join("; ");
    if (b.children?.length && !def.container) errors[`${at}.children`] = `${b.type} can't contain blocks`;
    let children = b.children;
    if (b.children?.length && def.container) {
      const nested = validateBlocks(b.children, `${at}.children`);
      Object.assign(errors, nested.errors);
      nested.permissions.forEach((p) => permissions.add(p));
      children = nested.blocks;
    }
    return { ...b, props: props.success ? (props.data as Record<string, unknown>) : b.props, children };
  });
  return { blocks: out, errors, permissions };
}

export function blockCatalog() {
  return Object.entries(blockRegistry).map(([type, def]) => ({
    type,
    label: def.label,
    group: def.group,
    container: !!def.container,
    permission: def.permission ?? null,
    defaults: def.defaults,
    schema: z.toJSONSchema(def.props, { unrepresentable: "any", io: "input" }),
  }));
}
