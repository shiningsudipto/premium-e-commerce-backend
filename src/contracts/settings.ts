import { z } from "zod";
import { createSettings, defineSettings } from "../core/settings.js";

// The settings registry. Admin screens are generated from this list (grouped by key prefix).
// Phase 1 product decisions (D1, D3, D4, D6) are settings so they can change without a deploy.
export const settingsRegistry = defineSettings({
  "store.name": {
    schema: z.string().min(1),
    default: "Premium EC",
    scopes: ["global", "market"],
    permission: "settings.write",
    description: "Store name used in emails and page titles.",
  },
  "store.support_email": {
    schema: z.email(),
    default: "support@example.com",
    scopes: ["global", "market"],
    permission: "settings.write",
    description: "Reply-to address for customer emails.",
  },
  "checkout.guest_enabled": {
    schema: z.boolean(),
    default: true,
    scopes: ["global", "channel", "market"],
    permission: "settings.write",
    description: "Allow customers to check out without an account.",
  },
  "cart.merge_strategy": {
    // D3
    schema: z.enum(["merge", "replace", "keep_customer"]),
    default: "merge",
    scopes: ["global"],
    permission: "settings.write",
    description: "What happens to a guest cart when the shopper signs in.",
  },
  "inventory.low_stock_threshold": {
    schema: z.number().int().min(0),
    default: 5,
    scopes: ["global"],
    permission: "settings.write",
    description: "Default low-stock threshold when a product or level has none.",
  },
  "orders.number_prefix": {
    // D6: global sequence, displayed with a prefix
    schema: z.string().max(10),
    default: "#",
    scopes: ["global", "channel"],
    permission: "settings.write",
    description: "Prefix shown before order numbers (e.g. #1001).",
  },
  "orders.pending_payment_ttl_minutes": {
    // D4: stock is reserved at order placement and released if payment never arrives
    schema: z.number().int().min(0),
    default: 60,
    scopes: ["global"],
    permission: "settings.write",
    description:
      "Cancel online-payment orders still awaiting payment after this many minutes and release their stock. 0 disables. Pay-later orders (manual/COD) are exempt.",
  },
  "payments.manual.enabled": {
    schema: z.boolean(),
    default: true,
    scopes: ["global", "market"],
    permission: "payments.settings.write",
    description: "Offer the manual payment method (cash on delivery / bank transfer).",
  },
  "payments.manual.label": {
    schema: z.string().min(1),
    default: "Cash on delivery",
    scopes: ["global", "market"],
    permission: "payments.settings.write",
    description: "Name of the manual payment method shown at checkout.",
  },
  "payments.manual.instructions": {
    schema: z.string(),
    default: "Pay the courier in cash when your order arrives.",
    scopes: ["global", "market"],
    permission: "payments.settings.write",
    description: "Instructions shown on the confirmation page and email.",
  },
  "search.min_query_length": {
    schema: z.number().int().min(1).max(10),
    default: 2,
    scopes: ["global"],
    permission: "settings.write",
    description: "Shortest query the search endpoints accept.",
  },
  "notifications.from_name": {
    schema: z.string().min(1),
    default: "Premium EC",
    scopes: ["global", "market"],
    permission: "notifications.templates.write",
    description: "Sender name on customer emails.",
  },
});

export const settings = createSettings(settingsRegistry);
export type SettingKey = keyof typeof settingsRegistry;
