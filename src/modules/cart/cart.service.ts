import { settings } from "../../contracts/settings.js";
import type { AddressInput } from "../../contracts/common.js";
import type { Actor } from "../../core/actor.js";
import { DomainError, notFound } from "../../core/errors.js";
import { loadTopology, type MarketInfo } from "../../core/request-context.js";
import { writeEvent } from "../../core/outbox.js";
import { verifyToken } from "../../core/tokens.js";
import { Prisma, type Cart, type CartLine, type OversellPolicy } from "../../generated/prisma/client.js";
import { prisma } from "../../lib/prisma.js";
import { availability } from "../inventory/inventory.service.js";
import { pricingContext, resolvePrices } from "../pricing/pricing.service.js";
import { evaluateCart, HARD_CODE_REJECTIONS, normalizeCode } from "../promotions/promotions.service.js";
import { freeShippingThresholdFor, ratesFor } from "../shipping/shipping.service.js";
import { calculate as calculateTax } from "../tax/tax.service.js";

type Tx = Prisma.TransactionClient;
type Db = Tx | typeof prisma;

const MAX_QTY = 999;
const MAX_LINES = 100;

export type LineIssue = { code: "UNAVAILABLE"; message: string } | { code: "INSUFFICIENT_STOCK"; message: string; available: number };

export type CartLineView = {
  id: string;
  variantId: string;
  productId: string;
  productHandle: string;
  title: string;
  variantTitle: string;
  sku: string;
  optionValues: Record<string, string>;
  image: { url: string; alt: string | null } | null;
  quantity: number;
  unitPriceMinor: number;
  compareAtMinor: number | null;
  // unit price × quantity, before discounts
  totalMinor: number;
  discountMinor: number;
  taxMinor: number;
  customizations: Record<string, unknown>;
  issues: LineIssue[];
  // internal, used by checkout; not exposed through the response schema
  _snapshot: { costMinor: number | null; oversellPolicy: OversellPolicy; taxClassId: string | null };
};

export type CartView = Awaited<ReturnType<typeof buildView>>;

async function marketOf(marketId: string): Promise<MarketInfo> {
  const market = (await loadTopology()).markets.find((m) => m.id === marketId);
  if (!market) throw new DomainError("CART_INVALID", "The cart's market is no longer active");
  return market;
}

// Re-prices and re-validates the cart from current catalog, price and stock data. The API
// is the single source of truth for totals (spec §5.6).
async function buildView(cart: Cart & { lines: CartLine[] }, customerGroupId: string | null, db: Db = prisma) {
  const market = await marketOf(cart.marketId);
  const variantIds = [...new Set(cart.lines.map((l) => l.variantId))];
  const variants = await db.variant.findMany({
    where: { id: { in: variantIds } },
    include: {
      product: {
        select: {
          id: true,
          handle: true,
          title: true,
          status: true,
          archivedAt: true,
          publishAt: true,
          oversellPolicy: true,
          taxClassId: true,
          media: { orderBy: { position: "asc" }, select: { variantIds: true, media: { select: { url: true, alt: true } } } },
        },
      },
    },
  });
  const byId = new Map(variants.map((v) => [v.id, v]));

  // tier pricing uses the variant's total quantity across lines
  const qtyByVariant = new Map<string, number>();
  for (const l of cart.lines) qtyByVariant.set(l.variantId, (qtyByVariant.get(l.variantId) ?? 0) + l.quantity);
  const pctx = pricingContext({ market, channel: { id: cart.channelId, handle: "" } }, customerGroupId);
  const [prices, stock] = await Promise.all([resolvePrices(variantIds, pctx, qtyByVariant, db), availability(variantIds)]);

  const now = new Date();
  const lines: Omit<CartLineView, "taxMinor" | "discountMinor">[] = cart.lines
    .sort((a, b) => a.createdAt.getTime() - b.createdAt.getTime())
    .map((l) => {
      const v = byId.get(l.variantId);
      const price = prices.get(l.variantId);
      const issues: LineIssue[] = [];
      const sellable = v && !v.archivedAt && v.product.status === "ACTIVE" && !v.product.archivedAt && (!v.product.publishAt || v.product.publishAt <= now);
      if (!sellable || !price) issues.push({ code: "UNAVAILABLE", message: "This item is no longer available" });
      else if (v.product.oversellPolicy === "DENY") {
        const available = stock.get(l.variantId) ?? 0;
        if ((qtyByVariant.get(l.variantId) ?? 0) > available) {
          issues.push({ code: "INSUFFICIENT_STOCK", message: available > 0 ? `Only ${available} left` : "Out of stock", available: Math.max(available, 0) });
        }
      }
      const unit = price?.unitPriceMinor ?? 0;
      const image = v?.product.media.find((m) => m.variantIds.includes(l.variantId)) ?? v?.product.media[0];
      return {
        id: l.id,
        variantId: l.variantId,
        productId: v?.product.id ?? "",
        productHandle: v?.product.handle ?? "",
        title: v?.product.title ?? "Unavailable item",
        variantTitle: v?.title ?? "",
        sku: v?.sku ?? "",
        optionValues: (v?.optionValues ?? {}) as Record<string, string>,
        image: image?.media ?? null,
        quantity: l.quantity,
        unitPriceMinor: unit,
        compareAtMinor: price?.compareAtMinor ?? null,
        totalMinor: unit * l.quantity,
        customizations: l.customizations as Record<string, unknown>,
        issues,
        _snapshot: { costMinor: v?.costMinor ?? null, oversellPolicy: v?.product.oversellPolicy ?? "DENY", taxClassId: v?.product.taxClassId ?? null },
      };
    });

  const billable = lines.filter((l) => !l.issues.some((i) => i.code === "UNAVAILABLE"));
  const subtotalMinor = billable.reduce((s, l) => s + l.totalMinor, 0);
  const weightGrams = billable.reduce((s, l) => s + (byId.get(l.variantId)?.weightGrams ?? 0) * l.quantity, 0);

  const address = cart.shippingAddress as AddressInput | null;
  const rateQuery = address ? { country: address.country, currency: cart.currency, subtotalMinor, weightGrams } : null;
  const shippingRates = rateQuery ? await ratesFor(rateQuery) : [];
  const selectedRate = cart.shippingRateId ? shippingRates.find((r) => r.id === cart.shippingRateId) : undefined;
  const cartIssues: { code: string; message: string }[] = [];
  if (cart.shippingRateId && !selectedRate) cartIssues.push({ code: "SHIPPING_UNAVAILABLE", message: "The selected shipping method is no longer available" });
  if (address && !shippingRates.length) cartIssues.push({ code: "SHIPPING_UNAVAILABLE", message: "We don't ship to this address yet" });
  const shippingMinor = selectedRate?.amountMinor ?? 0;

  // promotions run on the repriced lines and the chosen shipping method (spec §8.1 layers 4–5)
  const promo = await evaluateCart(
    {
      currency: cart.currency,
      channelId: cart.channelId,
      codes: cart.promotionCodes,
      customerId: cart.customerId,
      email: cart.email,
      groupId: customerGroupId,
      referral: cart.referral,
      country: address?.country ?? null,
      shippingRateId: selectedRate?.id ?? null,
      shippingMinor,
      lines: billable.map((l) => ({
        key: l.id,
        variantId: l.variantId,
        productId: l.productId,
        quantity: l.quantity,
        unitPriceMinor: l.unitPriceMinor,
        compareAtMinor: l.compareAtMinor,
        weightGrams: byId.get(l.variantId)?.weightGrams ?? 0,
      })),
    },
    db,
  );
  const discountByLine = new Map(promo.result.lines.map((l) => [l.key, l.discountMinor]));
  const itemsDiscountMinor = promo.result.itemsDiscountMinor;
  const shippingDiscountMinor = promo.result.shippingDiscountMinor;

  // tax is charged on what the shopper actually pays
  const tax = await calculateTax({
    lines: billable.map((l) => ({ key: l.id, amountMinor: l.totalMinor - (discountByLine.get(l.id) ?? 0), taxClassId: l._snapshot.taxClassId })),
    shippingMinor: shippingMinor - shippingDiscountMinor,
    address: address ? { country: address.country, region: address.region } : null,
    inclusive: market.taxInclusive,
  });
  const taxByLine = new Map(tax.lines.map((t) => [t.key, t.taxMinor]));

  const freeShippingThresholdMinor = await freeShippingThresholdFor(address?.country ?? market.countries[0] ?? "", cart.currency);

  return {
    id: cart.id,
    status: cart.status,
    currency: cart.currency,
    marketHandle: market.handle,
    taxInclusive: market.taxInclusive,
    email: cart.email,
    shippingAddress: address,
    billingAddress: cart.billingAddress as AddressInput | null,
    notes: cart.notes,
    lines: lines.map((l) => ({ ...l, discountMinor: discountByLine.get(l.id) ?? 0, taxMinor: taxByLine.get(l.id) ?? 0 })),
    itemCount: lines.reduce((s, l) => s + l.quantity, 0),
    shippingRates,
    selectedShippingRateId: selectedRate?.id ?? null,
    freeShipping: {
      thresholdMinor: freeShippingThresholdMinor,
      remainingMinor: freeShippingThresholdMinor === null ? null : Math.max(0, freeShippingThresholdMinor - subtotalMinor),
    },
    // explanation for the cart (spec §8.3): what applied, what didn't and why
    promotions: { codes: promo.codes, applied: promo.result.applied, rejected: promo.result.rejected },
    discountMinor: itemsDiscountMinor + shippingDiscountMinor,
    shippingDiscountMinor,
    subtotalMinor,
    shippingMinor,
    taxMinor: tax.totalTaxMinor,
    totalMinor: subtotalMinor - itemsDiscountMinor + shippingMinor - shippingDiscountMinor + (market.taxInclusive ? 0 : tax.totalTaxMinor),
    // internal, used by checkout; not exposed through the response schema
    _referral: promo.referral,
    weightGrams,
    issues: cartIssues,
    readyForCheckout: lines.length > 0 && lines.every((l) => l.issues.length === 0) && cartIssues.length === 0 && !!address && !!selectedRate,
    version: cart.version,
    updatedAt: cart.updatedAt,
  };
}

const groupOf = (actor: Actor | undefined) => (actor?.type === "customer" ? actor.groupId : null);

function owns(cart: Cart, actor: Actor | undefined) {
  if (actor?.type === "customer") return cart.customerId === actor.id;
  if (actor?.type === "guest") return cart.guestId === actor.id && !cart.customerId;
  return false;
}

export async function loadOwnedCart(cartId: string, actor: Actor | undefined, db: Db = prisma) {
  const cart = await db.cart.findUnique({ where: { id: cartId }, include: { lines: true } });
  // a cart that isn't yours looks the same as one that doesn't exist
  if (!cart || !owns(cart, actor)) throw notFound("Cart");
  return cart;
}

export async function viewCart(cartId: string, actor: Actor | undefined, db: Db = prisma) {
  return buildView(await loadOwnedCart(cartId, actor, db), groupOf(actor), db);
}

export async function viewLoadedCart(cart: Cart & { lines: CartLine[] }, actor: Actor | undefined, db: Db = prisma) {
  return buildView(cart, groupOf(actor), db);
}

function assertActive(cart: Cart) {
  if (cart.status !== "ACTIVE") throw new DomainError("CART_NOT_ACTIVE", "This cart has already been checked out");
}

// Returns the shopper's active cart for this market, creating one if needed.
export async function openCart(actor: Actor, market: MarketInfo, channelId: string, locale: string) {
  const owner = actor.type === "customer" ? { customerId: actor.id } : { guestId: actor.id!, customerId: null };
  const existing = await prisma.cart.findFirst({
    where: { ...owner, status: "ACTIVE", marketId: market.id },
    orderBy: { updatedAt: "desc" },
    include: { lines: true },
  });
  const cart =
    existing ??
    (await prisma.cart.create({
      data: { ...owner, marketId: market.id, channelId, currency: market.currency, locale },
      include: { lines: true },
    }));
  return buildView(cart, groupOf(actor));
}

async function touch(tx: Tx, cartId: string) {
  await tx.cart.update({ where: { id: cartId }, data: { version: { increment: 1 } } });
}

async function assertPurchasable(tx: Tx, cart: Cart, variantId: string, totalQty: number) {
  const variant = await tx.variant.findUnique({ where: { id: variantId }, include: { product: true } });
  const now = new Date();
  if (
    !variant ||
    variant.archivedAt ||
    variant.product.status !== "ACTIVE" ||
    variant.product.archivedAt ||
    (variant.product.publishAt && variant.product.publishAt > now)
  ) {
    throw new DomainError("NOT_FOUND", "Product not available");
  }
  const market = await marketOf(cart.marketId);
  const price = (await resolvePrices([variantId], pricingContext({ market, channel: { id: cart.channelId, handle: "" } }, null), new Map(), tx)).get(variantId);
  if (!price) throw new DomainError("PRICE_NOT_AVAILABLE", "This product can't be bought in this market");
  if (variant.product.oversellPolicy === "DENY") {
    const available = (await availability([variantId])).get(variantId) ?? 0;
    if (totalQty > available) {
      throw new DomainError("INSUFFICIENT_STOCK", available > 0 ? `Only ${available} left` : "Out of stock", { variantId, available: Math.max(available, 0) });
    }
  }
}

const sameCustomizations = (a: unknown, b: unknown) => JSON.stringify(a ?? {}) === JSON.stringify(b ?? {});

export async function addLine(cartId: string, actor: Actor, input: { variantId: string; quantity: number; customizations?: Record<string, unknown> }) {
  return prisma.$transaction(async (tx) => {
    const cart = await loadOwnedCart(cartId, actor, tx);
    assertActive(cart);
    const existing = cart.lines.find((l) => l.variantId === input.variantId && sameCustomizations(l.customizations, input.customizations));
    if (!existing && cart.lines.length >= MAX_LINES) throw new DomainError("CART_INVALID", "Cart is full");
    const variantTotal = cart.lines.filter((l) => l.variantId === input.variantId).reduce((s, l) => s + l.quantity, 0) + input.quantity;
    if ((existing?.quantity ?? 0) + input.quantity > MAX_QTY) throw new DomainError("CART_INVALID", `At most ${MAX_QTY} of an item`);
    await assertPurchasable(tx, cart, input.variantId, variantTotal);
    if (existing) await tx.cartLine.update({ where: { id: existing.id }, data: { quantity: existing.quantity + input.quantity } });
    else {
      await tx.cartLine.create({
        data: { cartId, variantId: input.variantId, quantity: input.quantity, customizations: (input.customizations ?? {}) as Prisma.InputJsonValue },
      });
    }
    await touch(tx, cartId);
    return viewCart(cartId, actor, tx);
  });
}

export async function updateLine(cartId: string, actor: Actor, lineId: string, quantity: number) {
  return prisma.$transaction(async (tx) => {
    const cart = await loadOwnedCart(cartId, actor, tx);
    assertActive(cart);
    const line = cart.lines.find((l) => l.id === lineId);
    if (!line) throw notFound("Cart line");
    if (quantity === 0) await tx.cartLine.delete({ where: { id: lineId } });
    else {
      if (quantity > line.quantity) {
        const variantTotal = cart.lines.filter((l) => l.variantId === line.variantId).reduce((s, l) => s + l.quantity, 0) - line.quantity + quantity;
        await assertPurchasable(tx, cart, line.variantId, variantTotal);
      }
      await tx.cartLine.update({ where: { id: lineId }, data: { quantity } });
    }
    await touch(tx, cartId);
    return viewCart(cartId, actor, tx);
  });
}

export async function removeLine(cartId: string, actor: Actor, lineId: string) {
  return updateLine(cartId, actor, lineId, 0);
}

export async function setDetails(
  cartId: string,
  actor: Actor,
  input: {
    email?: string | null;
    shippingAddress?: AddressInput | null;
    billingAddress?: AddressInput | null;
    notes?: string | null;
    acceptsMarketing?: boolean;
    // affiliate referral from the storefront's cookie (spec §7.3)
    referral?: Record<string, unknown> | null;
    // A/B assignments, so orders can be joined to variants (spec §5.1)
    experiments?: Record<string, string> | null;
  },
) {
  return prisma.$transaction(async (tx) => {
    const cart = await loadOwnedCart(cartId, actor, tx);
    assertActive(cart);
    const json = (v: object | null | undefined) => (v === undefined ? undefined : v === null ? Prisma.DbNull : (v as unknown as Prisma.InputJsonValue));
    await tx.cart.update({
      where: { id: cartId },
      data: {
        email: input.email?.toLowerCase(),
        shippingAddress: json(input.shippingAddress),
        billingAddress: json(input.billingAddress),
        notes: input.notes,
        acceptsMarketing: input.acceptsMarketing,
        referral: json(input.referral),
        experiments: json(input.experiments),
        // a new address can change which methods apply
        ...(input.shippingAddress !== undefined ? { shippingRateId: null } : {}),
        version: { increment: 1 },
      },
    });
    return viewCart(cartId, actor, tx);
  });
}

export async function selectShippingRate(cartId: string, actor: Actor, rateId: string) {
  return prisma.$transaction(async (tx) => {
    const cart = await loadOwnedCart(cartId, actor, tx);
    assertActive(cart);
    const view = await buildView(cart, groupOf(actor), tx);
    if (!view.shippingAddress) throw new DomainError("CART_INVALID", "Add a shipping address first");
    if (!view.shippingRates.some((r) => r.id === rateId)) throw new DomainError("SHIPPING_UNAVAILABLE", "That shipping method isn't available");
    await tx.cart.update({ where: { id: cartId }, data: { shippingRateId: rateId, version: { increment: 1 } } });
    return viewCart(cartId, actor, tx);
  });
}

// Promotion codes (spec §8.2). A code that can't be used at all (unknown, expired, used up)
// is refused; one that just isn't met yet stays on the cart with its reason, so the shopper
// sees e.g. "subtotal must be at least 5000".
export async function applyCode(cartId: string, actor: Actor, rawCode: string) {
  const code = normalizeCode(rawCode);
  return prisma.$transaction(async (tx) => {
    const cart = await loadOwnedCart(cartId, actor, tx);
    assertActive(cart);
    if (cart.promotionCodes.includes(code)) return viewCart(cartId, actor, tx);
    const max = await settings.get("promotions.max_codes_per_cart", { marketId: cart.marketId });
    if (cart.promotionCodes.length >= max)
      throw new DomainError("TOO_MANY_CODES", max === 1 ? "Only one code can be used per order" : `At most ${max} codes per order`);
    await tx.cart.update({ where: { id: cartId }, data: { promotionCodes: [...cart.promotionCodes, code], version: { increment: 1 } } });
    const view = await viewCart(cartId, actor, tx);
    const result = view.promotions.codes.find((c) => c.code === code);
    if (result?.status === "rejected" && HARD_CODE_REJECTIONS.includes(result.reason ?? "")) {
      throw new DomainError("PROMOTION_CODE_INVALID", result.reason === "NOT_FOUND" ? "That code isn't valid" : "That code can't be used", {
        code,
        reason: result.reason,
      });
    }
    return view;
  });
}

export async function removeCode(cartId: string, actor: Actor, rawCode: string) {
  const code = normalizeCode(rawCode);
  return prisma.$transaction(async (tx) => {
    const cart = await loadOwnedCart(cartId, actor, tx);
    assertActive(cart);
    await tx.cart.update({ where: { id: cartId }, data: { promotionCodes: cart.promotionCodes.filter((c) => c !== code), version: { increment: 1 } } });
    return viewCart(cartId, actor, tx);
  });
}

// Abandoned-cart recovery link (spec §6.11): a signed token reopens the cart for whoever
// follows it, if the cart is still active and isn't tied to another customer.
export async function recoverCart(actor: Actor, cartId: string) {
  return prisma.$transaction(async (tx) => {
    const cart = await tx.cart.findUnique({ where: { id: cartId }, include: { lines: true } });
    if (!cart || cart.status !== "ACTIVE") throw notFound("Cart");
    if (cart.customerId && !(actor.type === "customer" && actor.id === cart.customerId)) throw new DomainError("FORBIDDEN", "Sign in to restore this cart");
    // claim it if nobody has, and touch it either way: the shopper's open bag is their most
    // recently updated active cart, so the recovered one becomes the bag they see
    await tx.cart.update({
      where: { id: cartId },
      data: {
        version: { increment: 1 },
        ...(cart.customerId ? {} : actor.type === "customer" ? { customerId: actor.id, guestId: null } : { guestId: actor.id }),
      },
    });
    return viewCart(cartId, actor, tx);
  });
}

// Guest → customer cart on sign-in (D3, setting `cart.merge_strategy`). The guest token
// proves the caller owned the guest cart.
export async function mergeGuestCart(actor: Actor, guestToken: string, guestCartId: string) {
  if (actor.type !== "customer") throw new DomainError("FORBIDDEN", "Sign in to merge carts");
  const guest = await verifyToken(guestToken, ["guest"]);
  const strategy = await settings.get("cart.merge_strategy");

  const cartId = await prisma.$transaction(async (tx) => {
    const guestCart = await tx.cart.findUnique({ where: { id: guestCartId }, include: { lines: true } });
    if (!guestCart || guestCart.guestId !== guest.sub || guestCart.customerId) throw notFound("Cart");
    if (guestCart.status !== "ACTIVE") throw new DomainError("CART_NOT_ACTIVE", "Guest cart already used");

    const customerCart = await tx.cart.findFirst({
      where: { customerId: actor.id, status: "ACTIVE", marketId: guestCart.marketId },
      orderBy: { updatedAt: "desc" },
      include: { lines: true },
    });

    // no customer cart yet, or "replace": the guest cart becomes the customer's cart
    if (!customerCart || strategy === "replace") {
      if (customerCart) await tx.cart.update({ where: { id: customerCart.id }, data: { status: "MERGED" } });
      await tx.cart.update({ where: { id: guestCart.id }, data: { customerId: actor.id, version: { increment: 1 } } });
      return guestCart.id;
    }

    if (strategy === "merge") {
      for (const line of guestCart.lines) {
        const match = customerCart.lines.find((l) => l.variantId === line.variantId && sameCustomizations(l.customizations, line.customizations));
        if (match) await tx.cartLine.update({ where: { id: match.id }, data: { quantity: Math.min(MAX_QTY, match.quantity + line.quantity) } });
        else await tx.cartLine.update({ where: { id: line.id }, data: { cartId: customerCart.id } });
      }
      await tx.cart.update({ where: { id: customerCart.id }, data: { version: { increment: 1 } } });
    }
    // keep_customer: the guest lines are dropped
    await tx.cart.update({ where: { id: guestCart.id }, data: { status: "MERGED" } });
    return customerCart.id;
  });
  return viewCart(cartId, actor);
}

// Scheduled (spec §6.11): carts idle for `cart.abandoned_after_minutes` with a known email
// and marketing consent get one reminder. A cart that reached shipping details counts as an
// abandoned checkout. The recovery link itself is signed when the email is sent.
export async function detectAbandonedCarts() {
  if (!(await settings.get("cart.abandoned_emails_enabled"))) return 0;
  const minutes = await settings.get("cart.abandoned_after_minutes");
  const now = Date.now();
  const carts = await prisma.cart.findMany({
    where: {
      status: "ACTIVE",
      abandonedNotifiedAt: null,
      updatedAt: { lt: new Date(now - minutes * 60_000), gt: new Date(now - 7 * 86400_000) },
      lines: { some: {} },
      OR: [{ email: { not: null }, acceptsMarketing: true }, { customer: { acceptsMarketing: true, email: { not: null } } }],
    },
    select: { id: true, email: true, shippingAddress: true, customer: { select: { email: true } } },
    take: 200,
  });
  for (const c of carts) {
    await prisma.$transaction(async (tx) => {
      const claimed = await tx.cart.updateMany({ where: { id: c.id, abandonedNotifiedAt: null }, data: { abandonedNotifiedAt: new Date() } });
      if (!claimed.count) return;
      const type = c.shippingAddress ? "checkout.abandoned" : "cart.abandoned";
      await writeEvent(tx, type, { cartId: c.id, email: c.email ?? c.customer?.email }, { type: "system", id: "abandoned-carts" });
    });
  }
  return carts.length;
}
