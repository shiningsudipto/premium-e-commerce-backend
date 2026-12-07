import { settings } from "../../contracts/settings.js";
import type { Actor } from "../../core/actor.js";
import { DomainError } from "../../core/errors.js";
import { writeEvent } from "../../core/outbox.js";
import type { Prisma } from "../../generated/prisma/client.js";
import { currentTenantId, prisma } from "../../lib/prisma.js";
import { loadOwnedCart, viewCart, viewLoadedCart, type CartView } from "../cart/cart.service.js";
import { reserve } from "../inventory/inventory.service.js";
import { attributeOrder } from "../affiliates/affiliates.service.js";
import { addOrderEvent, formatOrderNumber } from "../orders/orders.service.js";
import { recordRedemptions } from "../promotions/promotions.service.js";
import { availableMethods, paymentProvider, startSession } from "../payments/payments.service.js";

type Tx = Prisma.TransactionClient;

const paymentContext = (cart: CartView, marketId: string) => ({ marketId, currency: cart.currency, totalMinor: cart.totalMinor });

export async function checkoutSummary(cartId: string, actor: Actor) {
  const cart = await viewCart(cartId, actor);
  const raw = await prisma.cart.findUniqueOrThrow({ where: { id: cartId }, select: { marketId: true, channelId: true } });
  return {
    cart,
    paymentMethods: await availableMethods(paymentContext(cart, raw.marketId)),
    guestCheckout: await settings.get("checkout.guest_enabled", { marketId: raw.marketId, channelId: raw.channelId }),
  };
}

function assertReady(cart: CartView) {
  if (!cart.lines.length) throw new DomainError("CART_EMPTY", "Your cart is empty");
  const lineIssues = cart.lines.filter((l) => l.issues.length);
  if (lineIssues.length) {
    const stock = lineIssues.find((l) => l.issues.some((i) => i.code === "INSUFFICIENT_STOCK"));
    throw new DomainError(stock ? "INSUFFICIENT_STOCK" : "CART_INVALID", "Some items in your cart need attention", {
      lines: lineIssues.map((l) => ({ lineId: l.id, issues: l.issues })),
    });
  }
  if (cart.issues.length) throw new DomainError("SHIPPING_UNAVAILABLE", cart.issues[0]!.message, { issues: cart.issues });
  if (!cart.shippingAddress) throw new DomainError("CART_INVALID", "Add a shipping address");
  if (!cart.selectedShippingRateId) throw new DomainError("CART_INVALID", "Choose a shipping method");
}

// Guests get a password-less customer record so they can claim the order by registering later.
async function guestCustomerId(tx: Tx, email: string): Promise<string | null> {
  const tenantId = currentTenantId();
  // Two guest orders with the same email can run at once; a plain insert would make the
  // second fail on the unique email (and a failed statement aborts the transaction).
  await tx.$executeRaw`
    INSERT INTO "Customer" ("id", "tenantId", "email", "tags", "updatedAt") VALUES (gen_random_uuid()::text, ${tenantId}, ${email}, '{}', now())
    ON CONFLICT ("tenantId", "email") DO NOTHING`;
  const row = await tx.customer.findUniqueOrThrow({
    where: { tenantId_email: { tenantId, email } },
    select: { id: true, passwordHash: true },
  });
  return row.passwordHash ? null : row.id;
}

// Order placement (spec §3.6): one transaction for validate → reprice → create order +
// snapshots → reserve stock → create payment → `order.placed`. Payment session creation
// happens after commit; the route requires an Idempotency-Key.
export async function placeOrder(cartId: string, actor: Actor, input: { paymentProvider: string; email?: string; notes?: string; locale: string }) {
  const placed = await prisma.$transaction(
    async (tx) => {
      // lock the cart row so two placements of one cart (different idempotency keys) serialize
      await tx.$executeRaw`SELECT 1 FROM "Cart" WHERE "id" = ${cartId} FOR UPDATE`;
      const raw = await loadOwnedCart(cartId, actor, tx);
      if (raw.status !== "ACTIVE") throw new DomainError("CART_NOT_ACTIVE", "This cart has already been checked out");

      const scope = { marketId: raw.marketId, channelId: raw.channelId };
      if (actor.type === "guest" && !(await settings.get("checkout.guest_enabled", scope))) {
        throw new DomainError("GUEST_CHECKOUT_DISABLED", "Sign in to check out");
      }

      // the final email drives per-customer promotion limits and self-referral checks
      if (input.email) raw.email = input.email.toLowerCase();
      const cart = await viewLoadedCart(raw, actor, tx);
      assertReady(cart);

      const customer = actor.type === "customer" ? await tx.customer.findUnique({ where: { id: actor.id }, select: { email: true } }) : null;
      const email = (input.email ?? cart.email ?? customer?.email)?.toLowerCase();
      if (!email) throw new DomainError("CART_INVALID", "An email address is required");

      const provider = paymentProvider(input.paymentProvider);
      if (!(await provider.isAvailable(paymentContext(cart, raw.marketId)))) {
        throw new DomainError("PAYMENT_PROVIDER_UNAVAILABLE", "That payment method isn't available for this order");
      }

      const customerId = actor.type === "customer" ? actor.id : await guestCustomerId(tx, email);
      const rate = cart.shippingRates.find((r) => r.id === cart.selectedShippingRateId)!;

      const order = await tx.order.create({
        data: {
          status: "PENDING_PAYMENT",
          customerId,
          email,
          currency: cart.currency,
          taxInclusive: cart.taxInclusive,
          subtotalMinor: cart.subtotalMinor,
          discountMinor: cart.discountMinor,
          shippingMinor: cart.shippingMinor,
          taxMinor: cart.taxMinor,
          totalMinor: cart.totalMinor,
          marketId: raw.marketId,
          channelId: raw.channelId,
          locale: raw.locale ?? input.locale,
          shippingAddress: cart.shippingAddress as unknown as Prisma.InputJsonValue,
          billingAddress: (cart.billingAddress ?? cart.shippingAddress) as unknown as Prisma.InputJsonValue,
          shippingMethod: { rateId: rate.id, name: rate.name, amountMinor: rate.amountMinor },
          notes: input.notes ?? cart.notes,
          promotions: cart.promotions.applied as unknown as Prisma.InputJsonValue,
          experiments: (raw.experiments ?? undefined) as Prisma.InputJsonValue | undefined,
          placedAt: new Date(),
          lines: {
            create: cart.lines.map((l) => ({
              productId: l.productId,
              variantId: l.variantId,
              titleSnapshot: l.title,
              variantTitle: l.variantTitle,
              skuSnapshot: l.sku,
              unitPriceMinor: l.unitPriceMinor,
              compareAtMinor: l.compareAtMinor,
              quantity: l.quantity,
              taxMinor: l.taxMinor,
              discountMinor: l.discountMinor,
              // order lines store what the buyer pays for the line
              totalMinor: l.totalMinor - l.discountMinor,
              costMinor: l._snapshot.costMinor,
              customizations: l.customizations as Prisma.InputJsonValue,
            })),
          },
        },
      });

      // stock is reserved at placement (D4); a DENY product without stock aborts the whole order
      const quantities = new Map<string, { quantity: number; policy: (typeof cart.lines)[number]["_snapshot"]["oversellPolicy"] }>();
      for (const l of cart.lines) {
        const prev = quantities.get(l.variantId);
        quantities.set(l.variantId, { quantity: (prev?.quantity ?? 0) + l.quantity, policy: l._snapshot.oversellPolicy });
      }
      await reserve(
        tx,
        actor,
        [...quantities].map(([variantId, q]) => ({ variantId, ...q })),
        order.id,
      );

      // usage limits are claimed atomically here; a promotion that ran out mid-checkout fails the order
      await recordRedemptions(tx, actor, { orderId: order.id, customerId, email, applied: cart.promotions.applied });
      await attributeOrder(tx, actor, order.id, cart._referral);

      const payment = await tx.payment.create({
        data: { orderId: order.id, provider: provider.key, amountMinor: order.totalMinor, currency: order.currency },
      });
      await tx.cart.update({ where: { id: cartId }, data: { status: "CONVERTED", completedOrderId: order.id, email } });
      await addOrderEvent(tx, order.id, actor, "status_changed", "Order placed", { to: "PENDING_PAYMENT", paymentProvider: provider.key });
      await writeEvent(
        tx,
        "order.placed",
        { orderId: order.id, number: order.number, customerId, email, totalMinor: order.totalMinor, currency: order.currency, paymentProvider: provider.key },
        actor,
      );
      return { order, payment, marketId: raw.marketId };
    },
    { timeout: 30_000 },
  );

  const number = await formatOrderNumber(placed.order.number, placed.order.channelId);
  const payment = await startSession(placed.payment.id, { orderNumber: number, email: placed.order.email, marketId: placed.marketId }, actor);
  return {
    orderId: placed.order.id,
    number,
    status: placed.order.status,
    totalMinor: placed.order.totalMinor,
    currency: placed.order.currency,
    payment: { id: payment.id, provider: payment.provider, status: payment.status, session: payment.session },
  };
}
