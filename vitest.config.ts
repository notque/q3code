import { defineConfig } from "vitest/config";

export default defineConfig({
  test: {
    passWithNoTests: true,
    projects: [
      {
        test: {
          name: "node",
          environment: "node",
          include: [
            "packages/contracts/tests/**/*.test.ts",
            "packages/core/tests/**/*.test.ts",
            "packages/providers/tests/**/*.test.ts",
            "apps/*/tests/**/*.test.ts",
            "tests/**/*.test.ts",
          ],
        },
      },
      {
        test: {
          name: "ui",
          environment: "jsdom",
          include: ["packages/ui/tests/**/*.test.{ts,tsx}"],
        },
      },
    ],
  },
});
