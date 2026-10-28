import { z } from "zod";
import { DomainError } from "../../core/errors.js";
import { ApiRouter } from "../../core/http.js";
import { applyPaymentWebhook } from "../orders/orders.service.js";
import { paymentProvider } from "./payments.service.js";

// Inbound provider callbacks (spec §5.7, §6.10). The raw body is kept for signature checks
// (see app.ts); each adapter verifies its own signature in parseWebhook, and processing is
// idempotent by provider event id.
export const paymentWebhooksRouter = new ApiRouter("/v1/webhooks/payments", "Webhooks").route({
  method: "post",
  path: "/:provider",
  summary: "Payment provider callback (signature-verified, idempotent)",
  auth: "public",
  params: z.object({ provider: z.string() }),
  status: 200,
  response: z.object({ received: z.literal(true) }),
  handler: async ({ params, req }) => {
    const provider = paymentProvider(params.provider);
    if (!provider.parseWebhook) throw new DomainError("NOT_FOUND", `${params.provider} has no webhooks`);
    const event = await provider.parseWebhook(req);
    await applyPaymentWebhook(provider.key, event);
    return { received: true as const };
  },
});
