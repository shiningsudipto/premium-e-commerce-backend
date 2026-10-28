# 0008 — Module layout

**Context.** Spec §3.3 suggests these files per module: routes, controller, service, repository, events and subscribers.

**Decision.** Each module has:

- `*.routes.ts`: route declarations with their schemas. Handlers are thin and play the controller's role.
- `*.service.ts`: business logic and Prisma queries. This is the only file other modules call for behaviour.
- `*.schemas.ts`: Zod schemas that other modules or the OpenAPI document reuse.
- `*.engine.ts`: pure functions (pricing, tax, shipping) with unit tests.
- `*.states.ts`: state machine tables.

There is no separate repository layer: with Prisma it mostly forwarded calls. ESLint enforces the boundary it was meant to protect (`eslint.config.js`): a module may import only another module's `service`, `engine`, `schemas` or `states` files.

Event subscribers live in `src/jobs/subscribers.ts` until a module has enough of them to justify its own `*.subscribers.ts`.
