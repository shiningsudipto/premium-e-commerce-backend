import { createStateMachine } from "../../core/state-machine.js";
import type { ReturnStatus } from "../../generated/prisma/enums.js";

// Spec §14.4. Steps may be skipped forward (a drop-off return needs no label or transit).
export const returnStates = createStateMachine<ReturnStatus>("Return", {
  REQUESTED: ["APPROVED", "REJECTED"],
  APPROVED: ["LABEL_ISSUED", "IN_TRANSIT", "RECEIVED"],
  LABEL_ISSUED: ["IN_TRANSIT", "RECEIVED"],
  IN_TRANSIT: ["RECEIVED"],
  RECEIVED: ["INSPECTED"],
  INSPECTED: ["COMPLETED", "PARTIALLY_ACCEPTED"],
  REJECTED: [],
  COMPLETED: [],
  PARTIALLY_ACCEPTED: [],
});
