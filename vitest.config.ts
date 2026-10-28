import { defineConfig } from "vitest/config";

export default defineConfig({
  test: {
    projects: [
      {
        test: {
          name: "unit",
          include: ["src/**/*.test.ts"],
          env: { NODE_ENV: "test" },
        },
      },
      {
        // Runs the real app against DATABASE_URL / MONGODB_URI. Tests create uniquely named
        // data and remove it afterwards.
        test: {
          name: "integration",
          include: ["test/**/*.int.test.ts"],
          env: { NODE_ENV: "test", RATE_LIMIT_ENABLED: "false" },
          testTimeout: 120_000,
          hookTimeout: 180_000,
          fileParallelism: false,
          sequence: { concurrent: false },
        },
      },
    ],
  },
});
