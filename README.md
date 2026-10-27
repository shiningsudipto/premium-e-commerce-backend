# premium-ec-backend

Express 5 + TypeScript API for Premium EC.

- **PostgreSQL** via Prisma 7 (`@prisma/adapter-pg`): relational/core data
- **MongoDB** via Mongoose: flexible/high-volume data (logs, events, etc.)

## Setup

```bash
npm install            # also runs prisma generate
cp .env.example .env   # then fill in DATABASE_URL / MONGODB_URI
npm run prisma:migrate # create tables in Postgres
npm run dev            # http://localhost:4000/api/health
```

## Scripts

| Script                    | Description                         |
| ------------------------- | ----------------------------------- |
| `npm run dev`             | Start with hot reload (tsx)         |
| `npm run build`           | Generate Prisma client + compile    |
| `npm start`               | Run compiled build from `dist/`     |
| `npm run typecheck`       | Type-check without emitting         |
| `npm run prisma:migrate`  | Create/apply a dev migration        |
| `npm run prisma:studio`   | Open Prisma Studio                  |

## Structure

```
prisma/schema.prisma      Postgres models
prisma7.config.ts         Prisma CLI config
src/
  server.ts               Entry: connects DBs, starts HTTP server
  app.ts                  Express app + middleware
  config/env.ts           Validated env vars (zod)
  lib/prisma.ts           Prisma client
  lib/mongo.ts            Mongoose connection
  models/                 Mongoose models
  modules/<feature>/      Feature routes/controllers/services
  routes/index.ts         Mounts feature routers under /api
  middleware/             Error handling
```
