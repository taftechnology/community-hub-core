import { defineConfig } from "vitest/config";

export default defineConfig({
  test: {
    environment: "jsdom",
    globals: true,
    include: ["src/**/*.test.ts", "src/**/*.test.tsx"],
    // CI runs other suites beside this one, and an axe run that takes 0.2 s alone has passed 5 s
    // there. A test that times out also fails the next one, because axe is still running.
    testTimeout: 20_000,
  },
});
