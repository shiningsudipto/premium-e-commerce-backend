import type { Request } from "express";
import { DomainError } from "../core/errors.js";

// PayoutProvider adapter (spec §7.6, §11.4). Which bank or wallet providers offer usable payout
// APIs is still open (D24), so the manual provider ships first: payouts are sent outside the
// system and recorded with a reference. Provider adapters implement the same interface.
export type PayoutAccount = { type: string; label: string; details: Record<string, string> };

export type PayoutResult =
  // sent and settled immediately
  | { status: "paid"; providerRef: string }
  // accepted; the final status arrives later by webhook or polling
  | { status: "processing"; providerRef: string }
  // nothing was sent: staff pay by hand and record the reference
  | { status: "manual" };

export type PayoutWebhookEvent = { eventId: string; providerRef: string; status: "paid" | "failed"; failureReason?: string };

export interface PayoutProvider {
  key: string;
  validateAccount(account: PayoutAccount): Promise<{ ok: boolean; message?: string }>;
  createPayout(input: { payoutId: string; amountMinor: number; currency: string; account: PayoutAccount | null }): Promise<PayoutResult>;
  getStatus(providerRef: string): Promise<{ status: "paid" | "processing" | "failed"; failureReason?: string }>;
  parseWebhook?(req: Request): Promise<PayoutWebhookEvent>;
  healthCheck(): Promise<{ ok: boolean; message?: string }>;
}

export const manualPayoutProvider: PayoutProvider = {
  key: "manual",
  async validateAccount(account) {
    const number = account.details.accountNumber ?? account.details.walletNumber;
    return number && number.replace(/\D/g, "").length >= 6 ? { ok: true } : { ok: false, message: "An account or wallet number is required" };
  },
  async createPayout() {
    return { status: "manual" };
  },
  async getStatus() {
    return { status: "processing" };
  },
  async healthCheck() {
    return { ok: true, message: "manual payouts" };
  },
};

const providers = new Map<string, PayoutProvider>([[manualPayoutProvider.key, manualPayoutProvider]]);

export function registerPayoutProvider(provider: PayoutProvider) {
  providers.set(provider.key, provider);
}

export function payoutProvider(key: string): PayoutProvider {
  const p = providers.get(key);
  if (!p) throw new DomainError("BAD_REQUEST", `Unknown payout provider ${key}`);
  return p;
}

export const allPayoutProviders = () => [...providers.values()];
