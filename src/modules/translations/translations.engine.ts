import { z } from "zod";

// Content translations (spec §9.6). The source language is English; Bangla (and any other locale a
// market lists) is stored as translated fields per entity. Pure functions here: what can be
// translated per entity type, and how a translation is laid over the source text. Anything missing
// or blank in a translation falls back to the source.

export const SOURCE_LOCALE = "en";

export const TRANSLATABLE = ["PRODUCT", "CATEGORY", "COLLECTION", "PAGE", "MENU"] as const;
export type TranslatableType = (typeof TRANSLATABLE)[number];

const text = (max: number) => z.string().trim().max(max).optional();
const seo = z
  .object({ title: text(200), description: text(500) })
  .partial()
  .optional();
// source text → translation, for option values and menu labels
const labelMap = z.record(z.string().max(200), z.string().trim().max(200)).optional();

export const translationFields = {
  PRODUCT: z
    .object({
      title: text(200),
      // rich text document (same shape as the product's description)
      description: z.unknown().optional(),
      seo,
      // keyed by the source option name: { Colour: { name: "রং", values: { Tan: "ট্যান" } } }
      options: z.record(z.string().max(100), z.object({ name: text(100), values: labelMap }).partial()).optional(),
    })
    .strict(),
  CATEGORY: z.object({ name: text(200), description: z.unknown().optional(), seo }).strict(),
  COLLECTION: z.object({ title: text(200), description: z.unknown().optional(), seo }).strict(),
  // a translated page carries its own block tree (validated like the source's by the pages service)
  PAGE: z.object({ title: text(200), seo, blocks: z.array(z.unknown()).max(200).optional() }).strict(),
  MENU: z.object({ labels: labelMap }).strict(),
} as const;

export type ProductTranslation = z.infer<typeof translationFields.PRODUCT>;
export type CategoryTranslation = z.infer<typeof translationFields.CATEGORY>;
export type CollectionTranslation = z.infer<typeof translationFields.COLLECTION>;
export type PageTranslation = z.infer<typeof translationFields.PAGE>;
export type MenuTranslation = z.infer<typeof translationFields.MENU>;

const filled = (v: unknown): v is string => typeof v === "string" && v.trim().length > 0;
// a rich text document counts as given unless it's null/empty
const hasDoc = (v: unknown) => v !== undefined && v !== null && !(typeof v === "string" && !v.trim());

export function mergeSeo<S>(source: S, t: { title?: string; description?: string } | undefined): S {
  if (!t) return source;
  const base = (source && typeof source === "object" ? source : {}) as Record<string, unknown>;
  return {
    ...base,
    ...(filled(t.title) ? { title: t.title } : {}),
    ...(filled(t.description) ? { description: t.description } : {}),
  } as S;
}

// Removes blank values, so saving an emptied field means "use the source text" again.
export function cleanFields(type: TranslatableType, fields: Record<string, unknown>): Record<string, unknown> {
  const out: Record<string, unknown> = {};
  for (const [key, value] of Object.entries(fields)) {
    if (value === undefined || value === null) continue;
    if (typeof value === "string") {
      if (value.trim()) out[key] = value.trim();
    } else if (key === "seo" && typeof value === "object") {
      const s = Object.fromEntries(Object.entries(value as Record<string, unknown>).filter(([, v]) => filled(v)));
      if (Object.keys(s).length) out[key] = s;
    } else if ((key === "labels" || (type === "PRODUCT" && key === "options")) && typeof value === "object") {
      const cleaned = cleanMap(key, value as Record<string, unknown>);
      if (Object.keys(cleaned).length) out[key] = cleaned;
    } else if (key === "blocks" && Array.isArray(value)) {
      if (value.length) out[key] = value;
    } else if (hasDoc(value)) out[key] = value;
  }
  return out;
}

function cleanMap(key: string, map: Record<string, unknown>): Record<string, unknown> {
  if (key === "labels") return Object.fromEntries(Object.entries(map).filter(([, v]) => filled(v)));
  const out: Record<string, unknown> = {};
  for (const [name, entry] of Object.entries(map)) {
    const e = (entry ?? {}) as { name?: string; values?: Record<string, string> };
    const values = Object.fromEntries(Object.entries(e.values ?? {}).filter(([, v]) => filled(v)));
    const next = { ...(filled(e.name) ? { name: e.name.trim() } : {}), ...(Object.keys(values).length ? { values } : {}) };
    if (Object.keys(next).length) out[name] = next;
  }
  return out;
}

// ── Products ──

type Option = { name: string; values: string[] };

export function translateOptions(options: Option[], t: ProductTranslation["options"]): Option[] {
  if (!t) return options;
  return options.map((o) => {
    const entry = t[o.name];
    return {
      name: filled(entry?.name) ? entry.name : o.name,
      values: o.values.map((v) => (filled(entry?.values?.[v]) ? entry.values[v]! : v)),
    };
  });
}

// Variant option values use the same names and values as the options, so both are translated the
// same way and the storefront's option picker still matches variants. The variant title is rebuilt
// when it was the usual "Value / Value" form; a custom title stays as written.
export function translateVariant<V extends { title: string; optionValues: Record<string, string> }>(
  variant: V,
  options: Option[],
  t: ProductTranslation["options"],
): V {
  if (!t) return variant;
  const nameFor = (name: string) => (filled(t[name]?.name) ? t[name]!.name! : name);
  const valueFor = (name: string, value: string) => {
    const translated = t[name]?.values?.[value];
    return filled(translated) ? translated : value;
  };
  const optionValues = Object.fromEntries(Object.entries(variant.optionValues).map(([name, value]) => [nameFor(name), valueFor(name, value)]));
  const inOrder = (map: (name: string, value: string) => string) =>
    options
      .filter((o) => variant.optionValues[o.name])
      .map((o) => map(o.name, variant.optionValues[o.name]!))
      .join(" / ");
  const sourceTitle = inOrder((_, value) => value);
  const title = sourceTitle && variant.title === sourceTitle ? inOrder(valueFor) : variant.title;
  return { ...variant, optionValues, title };
}

export function translateProductText<P extends { title: string; options: unknown; description?: unknown; seo?: unknown }>(
  product: P,
  t: ProductTranslation | undefined,
): P {
  if (!t) return product;
  return {
    ...product,
    title: filled(t.title) ? t.title : product.title,
    ...("description" in product ? { description: hasDoc(t.description) ? t.description : product.description } : {}),
    ...("seo" in product ? { seo: mergeSeo(product.seo, t.seo) } : {}),
    options: translateOptions((product.options ?? []) as Option[], t.options),
  };
}

// ── Categories, collections ──

export function translateCategory<C extends { name: string; description?: unknown; seo?: unknown }>(category: C, t: CategoryTranslation | undefined): C {
  if (!t) return category;
  return {
    ...category,
    name: filled(t.name) ? t.name : category.name,
    ...("description" in category ? { description: hasDoc(t.description) ? t.description : category.description } : {}),
    ...("seo" in category ? { seo: mergeSeo(category.seo, t.seo) } : {}),
  };
}

export function translateCollection<C extends { title: string; description?: unknown; seo?: unknown }>(collection: C, t: CollectionTranslation | undefined): C {
  if (!t) return collection;
  return {
    ...collection,
    title: filled(t.title) ? t.title : collection.title,
    ...("description" in collection ? { description: hasDoc(t.description) ? t.description : collection.description } : {}),
    ...("seo" in collection ? { seo: mergeSeo(collection.seo, t.seo) } : {}),
  };
}

// ── Pages, menus ──

export function translatePage<P extends { title: string; seo: unknown; blocks: unknown }>(page: P, t: PageTranslation | undefined): P {
  if (!t) return page;
  return {
    ...page,
    title: filled(t.title) ? t.title : page.title,
    seo: mergeSeo(page.seo, t.seo),
    blocks: overlayBlocks(page.blocks, t.blocks),
  };
}

// The text a translation may change in each block type: everything else (links, media, HTML,
// settings, numbers, the tree itself) always comes from the English page. "items[].question" means
// that prop of every item in the `items` list.
export const BLOCK_TEXT: Record<string, string[]> = {
  hero: ["eyebrow", "badge", "heading", "subheading", "ctaLabel", "secondaryCtaLabel", "highlights[].value", "highlights[].label"],
  heading_text: ["eyebrow", "heading", "headingAccent", "body", "ctaLabel"],
  content_stack: ["elements[].text", "elements[].author", "elements[].label", "elements[].rows[].label", "elements[].rows[].value"],
  rich_text: ["document"],
  image: ["alt", "caption"],
  carousel: ["title", "subtitle", "slides[].heading", "slides[].body", "slides[].linkLabel"],
  product_grid: ["title", "subtitle"],
  collection_list: ["title"],
  recommendations: ["title"],
  testimonial: ["items[].quote", "items[].author", "items[].role", "items[].badge"],
  faq: ["title", "items[].question", "items[].answer"],
  countdown: ["eyebrow", "heading", "ctaLabel"],
  newsletter: ["heading", "body", "buttonLabel", "submitLabel"],
  tabs: ["items[].title", "items[].heading", "items[].content"],
  accordion: ["title", "items[].title", "items[].content"],
};

type BlockNode = { id?: unknown; type?: unknown; props?: Record<string, unknown>; children?: unknown };

const isNode = (v: unknown): v is BlockNode => !!v && typeof v === "object" && typeof (v as BlockNode).type === "string";

// Copies one translatable text from the translation onto the current block props. Paths name a
// prop ("heading"), a prop of every list item ("items[].quote"), or deeper lists
// ("elements[].rows[].label"). List items only line up while the list keeps its length.
function copyText(target: Record<string, unknown>, from: Record<string, unknown>, path: string) {
  const at = path.indexOf("[].");
  if (at >= 0) {
    const list = path.slice(0, at);
    const rest = path.slice(at + 3);
    const own = target[list];
    const theirs = from[list];
    if (!Array.isArray(own) || !Array.isArray(theirs) || own.length !== theirs.length) return;
    target[list] = own.map((item, i) => {
      const t = theirs[i];
      if (!item || typeof item !== "object" || !t || typeof t !== "object") return item;
      const copy = { ...(item as Record<string, unknown>) };
      copyText(copy, t as Record<string, unknown>, rest);
      return copy;
    });
    return;
  }
  const value = from[path];
  if (value !== undefined && value !== null && value !== "") target[path] = value;
}

function indexById(blocks: unknown, out = new Map<string, BlockNode>()) {
  if (Array.isArray(blocks)) {
    for (const b of blocks) {
      if (!isNode(b)) continue;
      if (typeof b.id === "string" && b.id) out.set(b.id, b);
      indexById(b.children, out);
    }
  }
  return out;
}

// The English page's current tree with the translated text laid over it. Blocks are matched by
// their id (anywhere in the tree), else by position and type among their siblings; blocks added
// to the English page after the translation simply show in English.
export function overlayBlocks(source: unknown, translated: unknown): unknown {
  if (!Array.isArray(source) || !Array.isArray(translated) || !translated.length) return source;
  const byId = indexById(translated);
  const walk = (nodes: unknown[], theirs: unknown[]): unknown[] =>
    nodes.map((node, i) => {
      if (!isNode(node)) return node;
      const sibling = theirs[i];
      const match =
        (typeof node.id === "string" && node.id ? byId.get(node.id) : undefined) ??
        (isNode(sibling) && sibling.type === node.type && !(typeof sibling.id === "string" && sibling.id && sibling.id !== node.id) ? sibling : undefined);
      const props = { ...(node.props ?? {}) };
      if (match && match.type === node.type) {
        for (const path of BLOCK_TEXT[node.type as string] ?? []) copyText(props, match.props ?? {}, path);
      }
      const children = Array.isArray(node.children) ? walk(node.children, match && Array.isArray(match.children) ? match.children : []) : node.children;
      return { ...node, props, ...(node.children !== undefined ? { children } : {}) };
    });
  return walk(source, translated);
}

type MenuNode = { label?: unknown; children?: unknown };

export function translateMenuItems(items: unknown, labels: Record<string, string> | undefined): unknown {
  if (!labels || !Array.isArray(items)) return items;
  return items.map((raw) => {
    if (!raw || typeof raw !== "object") return raw;
    const item = raw as MenuNode;
    const label = typeof item.label === "string" && filled(labels[item.label]) ? labels[item.label] : item.label;
    return { ...item, label, ...(item.children ? { children: translateMenuItems(item.children, labels) } : {}) };
  });
}

// Every distinct label in a menu tree, for the translations editor.
export function menuLabels(items: unknown, out = new Set<string>()): string[] {
  if (Array.isArray(items)) {
    for (const raw of items) {
      const item = (raw ?? {}) as MenuNode;
      if (typeof item.label === "string" && item.label.trim()) out.add(item.label);
      if (item.children) menuLabels(item.children, out);
    }
  }
  return [...out];
}
