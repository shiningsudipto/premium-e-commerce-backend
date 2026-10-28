import js from "@eslint/js";
import tseslint from "typescript-eslint";

export default tseslint.config(
  { ignores: ["dist/", "src/generated/", "node_modules/", ".agents/", ".claude/", ".windsurf/"] },
  js.configs.recommended,
  ...tseslint.configs.recommended,
  {
    rules: {
      "@typescript-eslint/no-unused-vars": ["error", { argsIgnorePattern: "^_", varsIgnorePattern: "^_", destructuredArrayIgnorePattern: "^_" }],
      "@typescript-eslint/no-explicit-any": "off",
      "@typescript-eslint/no-empty-object-type": "off",
    },
  },
  {
    // Module boundaries (spec P2, plan A.1): another module is reached through its service,
    // engine, schemas or state machine — never its routes or internals.
    files: ["src/modules/**/*.ts"],
    rules: {
      "no-restricted-imports": [
        "error",
        {
          patterns: [
            {
              // "../../**" is shared code (core, contracts, lib, generated), not another module
              group: ["../*/*", "!../../**", "!../*/*.service.js", "!../*/*.engine.js", "!../*/*.schemas.js", "!../*/*.states.js"],
              message: "Import another module only through its *.service, *.engine, *.schemas or *.states file.",
            },
          ],
        },
      ],
    },
  },
);
