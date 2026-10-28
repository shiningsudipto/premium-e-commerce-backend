import { createStateMachine } from "../../core/state-machine.js";
import type { AffiliateStatus, EarningStatus, PayoutStatus } from "../../generated/prisma/enums.js";

// Spec §14.5
export const affiliateStates = createStateMachine<AffiliateStatus>("Affiliate", {
  PENDING: ["ACTIVE", "REJECTED"],
  ACTIVE: ["SUSPENDED", "CLOSED"],
  SUSPENDED: ["ACTIVE"],
  REJECTED: [],
  CLOSED: [],
});

// Spec §14.6. PAID earnings are never reversed in place: a negative REVERSAL entry offsets them.
export const earningStates = createStateMachine<EarningStatus>("Earning", {
  PENDING: ["APPROVED", "REVERSED"],
  APPROVED: ["PAID", "REVERSED"],
  PAID: [],
  REVERSED: [],
});

// Spec §14.7. Manual payouts go APPROVED → PAID directly; PROCESSING is for payout providers (Phase 4).
export const payoutStates = createStateMachine<PayoutStatus>("Payout", {
  DRAFT: ["APPROVED", "CANCELLED"],
  APPROVED: ["PROCESSING", "PAID", "CANCELLED"],
  PROCESSING: ["PAID", "FAILED"],
  FAILED: ["PROCESSING", "CANCELLED"],
  PAID: [],
  CANCELLED: [],
});
