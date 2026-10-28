import type { Request } from "express";
import { DomainError } from "../core/errors.js";

// PaymentProvider adapter (spec §11.4). Phase 1 ships the manual provider only;
// gateways (Stripe, AmarPay, SSLCommerz, ...) implement the same interface.
export type PaymentContext = { marketId: string; currency: string; totalMinor: number };

export type SessionInput = {
  paymentId: string;
  orderId: string;
  orderNumber: string;
  amountMinor: number;
  currency: string;
  email: string;
  marketId: string;
};

export type SessionResult = {
  providerRef?: string;
  // what the storefront needs to continue (redirect URL, client secret, instructions)
  session: Record<string, unknown>;
};

export type ProviderResult = { providerRef?: string; raw?: Record<string, unknown> };

export type PaymentWebhookEvent = {
  eventId: string;
  providerRef: string;
  type: "authorized" | "captured" | "failed" | "refunded";
  amountMinor?: number;
  raw: Record<string, unknown>;
};

export interface PaymentProvider {
  key: string;
  // Pay-later methods (cash on delivery, bank transfer) allow fulfillment before
  // payment is captured; see docs/adr/0006-pay-later-orders.md.
  payLater: boolean;
  label(ctx: PaymentContext): Promise<string>;
  isAvailable(ctx: PaymentContext): Promise<boolean>;
  createSession(input: SessionInput): Promise<SessionResult>;
  capture(input: { providerRef: string | null; amountMinor: number; reference?: string }): Promise<ProviderResult>;
  void(input: { providerRef: string | null }): Promise<ProviderResult>;
  refund(input: { providerRef: string | null; amountMinor: number; reference?: string }): Promise<ProviderResult>;
  parseWebhook?(req: Request): Promise<PaymentWebhookEvent>;
  healthCheck(): Promise<{ ok: boolean; message?: string }>;
}

const providers = new Map<string, PaymentProvider>();

export function registerPaymentProvider(provider: PaymentProvider) {
  providers.set(provider.key, provider);
}

export function paymentProvider(key: string): PaymentProvider {
  const provider = providers.get(key);
  if (!provider) throw new DomainError("PAYMENT_PROVIDER_UNAVAILABLE", `Unknown payment provider ${key}`);
  return provider;
}

export const allPaymentProviders = () => [...providers.values()];
