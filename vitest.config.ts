import { defineConfig } from "vitest/config";

export default defineConfig({
  test: {
    include: ["tests/unit/**/*.{test,spec}.{ts,mts,js,mjs}"],
    coverage: {
      provider: "v8",
      reporter: ["text", "json-summary", "html"],
      include: ["src/**/*.ts", "plugins/**/*.ts", "electron/**/*.ts"],
      exclude: [
        "**/*.d.ts",
        "**/*.d.cts",
        "src/vite-env.d.ts",
        "electron/sucrase.d.cts",
      ],
      // Report files no test imports as 0% instead of hiding them.
      all: true,
    },
  },
});
