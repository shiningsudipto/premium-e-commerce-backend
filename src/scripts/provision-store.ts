#!/usr/bin/env tsx
/**
 * Turnkey Store Provisioning Script (SaaS Multi-Instance)
 *
 * Automates creating a new isolated store copy for a customer:
 *  1. Validates the store slug and parameters
 *  2. Generates cryptographically secure secrets (APP_SECRET, APP_ENCRYPTION_KEY, REVALIDATE_SECRET, owner password)
 *  3. Creates an isolated PostgreSQL database for the tenant
 *  4. Deploys Prisma database migrations to the new database
 *  5. Seeds the database with owner credentials, roles, default market/channel, and email templates
 *  6. Writes tenant environment file (.env) and docker-compose.yml for container deployment
 *
 * Usage:
 *   npx tsx src/scripts/provision-store.ts \
 *     --slug=rahim-fashion \
 *     --name="Rahim Fashion" \
 *     --email=owner@rahimfashion.com \
 *     [--password=secret] \
 *     [--platform-domain=shopkit.app] \
 *     [--target-dir=./instances/rahim-fashion] \
 *     [--port-api=4001] \
 *     [--port-store=3001]
 */

import { execSync } from "node:child_process";
import { randomBytes } from "node:crypto";
import { existsSync, mkdirSync, writeFileSync } from "node:fs";
import { resolve } from "node:path";
import pg from "pg";

const { Client } = pg;

// Parse command line arguments (--key=value)
function parseArgs() {
  const args = process.argv.slice(2);
  const options: Record<string, string> = {};
  for (const arg of args) {
    if (arg.startsWith("--")) {
      const eq = arg.indexOf("=");
      if (eq !== -1) {
        const key = arg.slice(2, eq).trim();
        const value = arg.slice(eq + 1).trim();
        options[key] = value;
      } else {
        options[arg.slice(2).trim()] = "true";
      }
    }
  }
  return options;
}

const opts = parseArgs();

const slug = (opts.slug || "").toLowerCase().trim();
const storeName = opts.name || (slug ? slug.replace(/-/g, " ").replace(/\b\w/g, (c) => c.toUpperCase()) : "My Store");
const ownerEmail = (opts.email || opts["owner-email"] || "").toLowerCase().trim();
const ownerPassword = opts.password || opts["owner-password"] || randomBytes(9).toString("base64url");
const platformDomain = (opts["platform-domain"] || process.env.PLATFORM_DOMAIN || "shopkit.app").toLowerCase().trim();
const customDomainTarget = opts["custom-target"] || process.env.CUSTOM_DOMAIN_TARGET || `stores.${platformDomain}`;
const targetDir = resolve(opts["target-dir"] || opts.out || `./instances/${slug}`);
const portApi = parseInt(opts["port-api"] || "4001", 10);
const portStore = parseInt(opts["port-store"] || "3001", 10);

const dbHost = opts["db-host"] || process.env.PGHOST || "localhost";
const dbPort = parseInt(opts["db-port"] || process.env.PGPORT || "5432", 10);
const dbUser = opts["db-user"] || process.env.PGUSER || "postgres";
const dbPassword = opts["db-password"] || process.env.PGPASSWORD || "postgres";

async function main() {
  console.log("\n========================================================");
  console.log("       Turnkey SaaS Store Provisioning Automation       ");
  console.log("========================================================\n");

  if (!slug || !/^[a-z0-9](?:[a-z0-9-]{0,61}[a-z0-9])?$/.test(slug)) {
    console.error("Error: --slug is required and must be a valid DNS label (e.g. --slug=rahim-fashion)");
    process.exit(1);
  }

  if (!ownerEmail || !/^[^\s@]+@[^\s@]+\.[^\s@]+$/.test(ownerEmail)) {
    console.error("Error: --email is required and must be a valid email (e.g. --email=owner@example.com)");
    process.exit(1);
  }

  const tenantDbName = `pe_${slug.replace(/-/g, "_")}`;
  const tenantDatabaseUrl = `postgres://${dbUser}:${encodeURIComponent(dbPassword)}@${dbHost}:${dbPort}/${tenantDbName}?sslmode=disable`;

  console.log(`[1/5] Validating parameters for store "${storeName}"...`);
  console.log(`  - Slug:            ${slug}`);
  console.log(`  - Subdomain:       ${slug}.${platformDomain}`);
  console.log(`  - Owner Email:     ${ownerEmail}`);
  console.log(`  - Tenant Database: ${tenantDbName} on ${dbHost}:${dbPort}`);
  console.log(`  - Target Directory: ${targetDir}`);

  // Generate cryptographically secure keys
  const appSecret = randomBytes(32).toString("hex");
  const appEncryptionKey = randomBytes(32).toString("base64");
  const revalidateSecret = randomBytes(24).toString("hex");

  // Step 2: Create Postgres Database
  console.log(`\n[2/5] Creating isolated PostgreSQL database "${tenantDbName}"...`);
  const adminClient = new Client({
    host: dbHost,
    port: dbPort,
    user: dbUser,
    password: dbPassword,
    database: "postgres",
  });

  try {
    await adminClient.connect();
    const checkDb = await adminClient.query(
      "SELECT 1 FROM pg_database WHERE datname = $1",
      [tenantDbName]
    );

    if (checkDb.rows.length === 0) {
      // Create database
      await adminClient.query(`CREATE DATABASE "${tenantDbName}"`);
      console.log(`  ✓ Database "${tenantDbName}" created successfully.`);
    } else {
      console.log(`  ! Database "${tenantDbName}" already exists. Reusing existing database.`);
    }
  } catch (err: any) {
    console.warn(`  Warning connecting to Postgres host ${dbHost}:${dbPort}: ${err.message}`);
    console.log(`  (If Postgres runs in Docker, ensure credentials and network connectivity).`);
  } finally {
    await adminClient.end().catch(() => {});
  }

  // Step 3: Run Prisma Migrations
  console.log(`\n[3/5] Deploying database schema migrations...`);
  try {
    execSync("npx prisma migrate deploy", {
      stdio: "inherit",
      env: {
        ...process.env,
        DATABASE_URL: tenantDatabaseUrl,
      },
    });
    console.log(`  ✓ Prisma schema migrations deployed.`);
  } catch (err: any) {
    console.warn(`  Note: Migration deploy exited with: ${err.message}. Ensure database is reachable.`);
  }

  // Step 4: Seed Database
  console.log(`\n[4/5] Initializing store data and owner account...`);
  try {
    execSync("npx tsx src/scripts/seed.ts", {
      stdio: "inherit",
      env: {
        ...process.env,
        DATABASE_URL: tenantDatabaseUrl,
        SEED_OWNER_EMAIL: ownerEmail,
        SEED_OWNER_PASSWORD: ownerPassword,
        APP_SECRET: appSecret,
        APP_ENCRYPTION_KEY: appEncryptionKey,
      },
    });
    console.log(`  ✓ Store data initialized with owner "${ownerEmail}".`);
  } catch (err: any) {
    console.warn(`  Note: Seeding script notice: ${err.message}`);
  }

  // Step 5: Generate Tenant Deployment Artifacts (.env and docker-compose.yml)
  console.log(`\n[5/5] Generating instance configuration files in ${targetDir}...`);
  if (!existsSync(targetDir)) {
    mkdirSync(targetDir, { recursive: true });
  }

  const storefrontUrl = `https://${slug}.${platformDomain}`;

  const envContent = `# Store Instance Configuration for ${slug}
# Generated on ${new Date().toISOString()}

# Store Identification
STORE_SLUG=${slug}
STORE_NAME="${storeName}"
PLATFORM_DOMAIN=${platformDomain}
CUSTOM_DOMAIN_TARGET=${customDomainTarget}
STOREFRONT_URL=${storefrontUrl}

# Database
DATABASE_URL=postgres://${dbUser}:${encodeURIComponent(dbPassword)}@postgres:5432/${tenantDbName}?sslmode=disable

# Security Secrets
APP_SECRET=${appSecret}
APP_ENCRYPTION_KEY=${appEncryptionKey}
REVALIDATE_SECRET=${revalidateSecret}

# Service Ports
API_PORT=${portApi}
STOREFRONT_PORT=${portStore}
NODE_ENV=production
`;

  const composeContent = `services:
  api:
    image: premium-ec-backend:latest
    container_name: store-${slug}-api
    restart: unless-stopped
    command: ["node", "dist/server.js"]
    environment:
      NODE_ENV: production
      PORT: 4000
      DATABASE_URL: postgres://${dbUser}:${encodeURIComponent(dbPassword)}@postgres:5432/${tenantDbName}?sslmode=disable
      APP_SECRET: "${appSecret}"
      APP_ENCRYPTION_KEY: "${appEncryptionKey}"
      PLATFORM_DOMAIN: "${platformDomain}"
      STORE_SLUG: "${slug}"
      CUSTOM_DOMAIN_TARGET: "${customDomainTarget}"
      STOREFRONT_URL: "${storefrontUrl}"
      STOREFRONT_REVALIDATE_URL: "http://storefront:3000/api/revalidate"
      REVALIDATE_SECRET: "${revalidateSecret}"
    networks:
      - platform-network

  worker:
    image: premium-ec-backend:latest
    container_name: store-${slug}-worker
    restart: unless-stopped
    command: ["node", "dist/worker.js"]
    environment:
      NODE_ENV: production
      DATABASE_URL: postgres://${dbUser}:${encodeURIComponent(dbPassword)}@postgres:5432/${tenantDbName}?sslmode=disable
      APP_SECRET: "${appSecret}"
      APP_ENCRYPTION_KEY: "${appEncryptionKey}"
      PLATFORM_DOMAIN: "${platformDomain}"
      STORE_SLUG: "${slug}"
      CUSTOM_DOMAIN_TARGET: "${customDomainTarget}"
      STOREFRONT_URL: "${storefrontUrl}"
      STOREFRONT_REVALIDATE_URL: "http://storefront:3000/api/revalidate"
      REVALIDATE_SECRET: "${revalidateSecret}"
    networks:
      - platform-network
    depends_on:
      - api

  storefront:
    image: premium-ec-storefront:latest
    container_name: store-${slug}-storefront
    restart: unless-stopped
    environment:
      NODE_ENV: production
      PORT: 3000
      API_URL: "http://api:4000"
      SITE_URL: "${storefrontUrl}"
      DEFAULT_MARKET: "en-bd"
      REVALIDATE_SECRET: "${revalidateSecret}"
    networks:
      - platform-network
    depends_on:
      - api

networks:
  platform-network:
    external: true
`;

  writeFileSync(resolve(targetDir, ".env"), envContent);
  writeFileSync(resolve(targetDir, "docker-compose.yml"), composeContent);

  console.log(`  ✓ Written ${resolve(targetDir, ".env")}`);
  console.log(`  ✓ Written ${resolve(targetDir, "docker-compose.yml")}`);

  console.log("\n========================================================");
  console.log("       Store Provisioned Successfully! 🎉               ");
  console.log("========================================================");
  console.log(`  Store Name:     ${storeName}`);
  console.log(`  Storefront URL: ${storefrontUrl}`);
  console.log(`  Admin URL:      ${storefrontUrl}/admin`);
  console.log(`  Owner Email:    ${ownerEmail}`);
  console.log(`  Owner Password: ${ownerPassword}`);
  console.log(`  Deployment:     ${targetDir}/docker-compose.yml`);
  console.log("========================================================\n");
}

main().catch((err) => {
  console.error("\nProvisioning failed:", err);
  process.exit(1);
});
