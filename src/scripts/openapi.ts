// Writes openapi.json for the frontends' typed clients (R1): `npm run openapi`.
import { writeFileSync } from "node:fs";
import { buildOpenApi } from "../contracts/openapi.js";
import "../routes.js";

writeFileSync("openapi.json", JSON.stringify(buildOpenApi(), null, 2) + "\n");
console.log("openapi.json written");
process.exit(0);
