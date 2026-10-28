import { DomainError } from "./errors.js";

// Explicit transition tables (spec §14). Transitions not listed are rejected.
export function createStateMachine<S extends string>(name: string, transitions: Record<S, readonly S[]>) {
  return {
    name,
    transitions,
    can(from: S, to: S): boolean {
      return transitions[from]?.includes(to) ?? false;
    },
    assert(from: S, to: S): void {
      if (!transitions[from]?.includes(to)) {
        throw new DomainError("INVALID_STATE_TRANSITION", `${name} cannot move from ${from} to ${to}`, { from, to });
      }
    },
  };
}
