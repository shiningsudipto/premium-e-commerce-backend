// Temporary staff users for the frontends' end-to-end tests, with a known password and TOTP secret.
//   tsx src/scripts/e2e-staff.ts create [role] [--no-mfa] → prints { id, email, password, totpSecret } as JSON
//   tsx src/scripts/e2e-staff.ts delete <id>                → removes the user and their sessions
//   tsx src/scripts/e2e-staff.ts cleanup                    → removes every user this script created
// Without --no-mfa the user has MFA set up already; with it, sign-in asks them to enroll
// (when the role requires MFA) and totpSecret is null.
// Refuses to run against production, like the integration tests.
import { randomBytes } from "node:crypto";
import { generateSecret } from "otplib";
import { encryptSecret, hashPassword } from "../core/crypto.js";
import { DEFAULT_TENANT_ID, prisma } from "../lib/prisma.js";

if (process.env.NODE_ENV === "production" || /prod/i.test(process.env.DATABASE_URL ?? "")) {
  throw new Error("Refusing to create test staff in a production database");
}

async function create(roleName: string, withMfa: boolean) {
  const role = await prisma.role.findUniqueOrThrow({ where: { tenantId_name: { tenantId: DEFAULT_TENANT_ID, name: roleName } } });
  const email = `e2e-${randomBytes(4).toString("hex")}@test.local`;
  const password = randomBytes(12).toString("base64url");
  const totpSecret = withMfa ? generateSecret() : null;
  const user = await prisma.adminUser.create({
    data: {
      email,
      name: "E2E tester",
      passwordHash: await hashPassword(password),
      mfaEnabled: withMfa,
      mfaSecret: totpSecret ? encryptSecret(totpSecret) : null,
      roles: { create: { roleId: role.id } },
    },
  });
  console.log(JSON.stringify({ id: user.id, email, password, totpSecret }));
}

async function remove(id: string) {
  const user = await prisma.adminUser.findUnique({ where: { id } });
  if (!user?.email.startsWith("e2e-")) throw new Error("Only users created by this script can be deleted");
  await prisma.refreshToken.deleteMany({ where: { subjectId: id } });
  await prisma.adminUser.delete({ where: { id } });
  console.log(JSON.stringify({ deleted: id }));
}

async function cleanup() {
  const users = await prisma.adminUser.findMany({ where: { email: { startsWith: "e2e-", endsWith: "@test.local" } } });
  for (const user of users) await remove(user.id);
}

const [command, arg, ...flags] = process.argv.slice(2);
try {
  if (command === "create") await create(arg ?? "Owner", !flags.includes("--no-mfa"));
  else if (command === "delete" && arg) await remove(arg);
  else if (command === "cleanup") await cleanup();
  else throw new Error("usage: e2e-staff.ts create [role] [--no-mfa] | delete <id> | cleanup");
} finally {
  await prisma.$disconnect();
}
