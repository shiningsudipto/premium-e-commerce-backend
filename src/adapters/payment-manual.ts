import { settings } from "../contracts/settings.js";
import type { PaymentProvider } from "./payment.js";

// Manual payments: cash on delivery or bank transfer. Nothing is charged online; staff
// mark the payment as received (capture) and record refunds with a reference.
export const manualPaymentProvider: PaymentProvider = {
  key: "manual",
  payLater: true,

  label: (ctx) => settings.get("payments.manual.label", { marketId: ctx.marketId }),

  isAvailable: (ctx) => settings.get("payments.manual.enabled", { marketId: ctx.marketId }),

  async createSession(input) {
    return {
      session: {
        type: "manual",
        instructions: await settings.get("payments.manual.instructions", { marketId: input.marketId }),
      },
    };
  },

  async capture({ reference }) {
    return { providerRef: reference, raw: { manual: true } };
  },

  async void() {
    return { raw: { manual: true } };
  },

  async refund({ reference }) {
    return { providerRef: reference, raw: { manual: true } };
  },

  async healthCheck() {
    return { ok: true };
  },
};
