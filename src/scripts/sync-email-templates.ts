import { prisma } from "../lib/prisma.js";
import { ensureEmailTemplates } from "./email-templates.js";

// npm run email:templates — adds any missing customer email templates (English and Bangla)
// without touching ones that exist. Safe on a live database.
const { created } = await ensureEmailTemplates();
console.log(created.length ? `Created ${created.length} template(s):\n  ${created.join("\n  ")}` : "All email templates already exist.");
await prisma.$disconnect();
