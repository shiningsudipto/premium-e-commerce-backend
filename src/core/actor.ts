// Who is making the request (spec §3.3 step 5). Set by the auth middleware.
export type Actor =
  | { type: "guest"; id: string }
  | { type: "customer"; id: string; roles: string[]; permissions: string[]; groupId: string | null }
  | { type: "admin"; id: string; roles: string[]; permissions: string[]; impersonating?: string }
  | { type: "apiKey"; id: string; permissions: string[] }
  | { type: "system"; id?: string };

export type ActorRef = { type: Actor["type"]; id?: string };

export const systemActor: Actor = { type: "system" };

export function actorRef(actor: Actor): ActorRef {
  return { type: actor.type, id: actor.id };
}

// Key for actor-scoped storage (idempotency keys, rate limits).
export function actorKey(actor: Actor | undefined): string {
  if (!actor) return "anonymous";
  return `${actor.type}:${actor.id ?? "-"}`;
}
