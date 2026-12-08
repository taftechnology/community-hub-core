import { defineConfig } from "vitest/config";

export default defineConfig({
  test: {
    globalSetup: ["./src/temp-folders.global-setup.ts"],
    include: ["src/**/*.test.ts", "journeys/**/*.test.ts"],
  },
});
