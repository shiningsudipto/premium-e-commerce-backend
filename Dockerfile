# Multi-stage Dockerfile for Backend API & Worker
FROM node:22-alpine AS builder

RUN apk add --no-cache openssl libc6-compat

WORKDIR /app
COPY package.json package-lock.json* ./
RUN npm install --ignore-scripts --legacy-peer-deps

COPY . .
RUN npx prisma generate
RUN npm run build

FROM node:22-alpine AS runner

RUN apk add --no-cache openssl libc6-compat

WORKDIR /app
ENV NODE_ENV=production

COPY package.json ./
COPY --from=builder /app/prisma7.config.ts* ./
COPY --from=builder /app/node_modules ./node_modules
COPY --from=builder /app/prisma ./prisma
COPY --from=builder /app/dist ./dist
COPY --from=builder /app/src/generated ./src/generated

EXPOSE 4000

CMD ["node", "dist/server.js"]
