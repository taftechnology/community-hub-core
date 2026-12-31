import eslint from "@eslint/js";
import eslintConfigPrettier from "eslint-config-prettier";
import tseslint from "typescript-eslint";

import communityHub from "./tooling/eslint-plugin-community-hub/index.js";

export default tseslint.config(
  eslint.configs.recommended,
  ...tseslint.configs.recommended,
  eslintConfigPrettier,
  {
    ignores: [
      "**/dist/**",
      "**/node_modules/**",
      "**/.turbo/**",
      "**/coverage/**",
      "**/fixtures/**",
    ],
  },
  {
    files: ["**/*.{js,ts,tsx}"],
    ignores: [
      "**/*.test.ts",
      "**/*.test.tsx",
      "**/*.test-d.ts",
      "**/src/testing.ts",
      "modules/core/access/infrastructure/testing.ts",
      "modules/features/website/infrastructure/testing.ts",
      "**/vitest.config.ts",
      "**/vitest.integration.config.ts",
      "**/global-setup.ts",
      "**/migrate-test.ts",
      "**/schema-test.ts",
      "**/drizzle.config.ts",
      "**/drizzle.schema.ts",
      "**/drizzle-test.config.ts",
      "tooling/eslint-plugin-community-hub/**",
    ],
    languageOptions: {
      parserOptions: {
        projectService: {
          allowDefaultProject: ["packages/db/src/plaintext.ts", "packages/db/test/run-lock.ts"],
        },
        tsconfigRootDir: import.meta.dirname,
      },
    },
    plugins: {
      "@community-hub": communityHub,
    },
    rules: {
      "@community-hub/no-encrypted-column-query": "error",
      "@community-hub/no-event-payload": "error",
      "@community-hub/no-kms-port-outside-crypto": "error",
      "@community-hub/no-restricted-disable": "error",
      "@community-hub/no-ts-ignore": "error",
      "@community-hub/no-crypto-testing-import": "error",
      "@community-hub/no-db-plaintext-import": "error",
    },
  },
  {
    files: ["**/packages/kernel/**/*.{js,ts}"],
    rules: {
      "no-restricted-imports": [
        "error",
        {
          paths: [
            {
              name: "@community-hub/db",
              message: "kernel must not import @community-hub/db (including import type).",
            },
          ],
        },
      ],
    },
  },
  {
    files: ["**/modules/core/tenancy/**/*.{js,ts}"],
    rules: {
      "no-restricted-imports": [
        "error",
        {
          paths: [
            {
              name: "@community-hub/crypto",
              message: "tenancy must not import @community-hub/crypto (including import type).",
            },
          ],
        },
      ],
    },
  },
  {
    files: ["**/apps/api/**/*.{js,ts}"],
    rules: {
      "no-restricted-imports": [
        "error",
        {
          paths: [
            {
              name: "@community-hub/kernel/module",
              message: "api must not import @community-hub/kernel/module.",
            },
          ],
        },
      ],
    },
  },
  {
    // CloudFront Functions run as a plain script: no modules, and `handler` is
    // called by CloudFront, not by this file.
    files: ["infra/modules/aws-admin-static/spa-rewrite.js"],
    languageOptions: {
      sourceType: "script",
      parserOptions: { projectService: false },
    },
    rules: {
      // These three need type information. This script has no types, tables,
      // events or KMS ports.
      "@community-hub/no-encrypted-column-query": "off",
      "@community-hub/no-event-payload": "off",
      "@community-hub/no-kms-port-outside-crypto": "off",
      "@typescript-eslint/no-unused-vars": ["error", { varsIgnorePattern: "^handler$" }],
    },
  },
  {
    files: ["**/packages/ui/scripts/**/*.mjs"],
    languageOptions: {
      globals: {
        process: "readonly",
      },
    },
  },
  {
    files: [
      "**/*.test.ts",
      "**/*.test.tsx",
      "**/*.test-d.ts",
      "**/src/testing.ts",
      "modules/core/access/infrastructure/testing.ts",
      "modules/features/website/infrastructure/testing.ts",
      "**/global-setup.ts",
      "**/migrate-test.ts",
      "**/schema-test.ts",
      "**/vitest.config.ts",
      "**/vitest.integration.config.ts",
      "**/drizzle.config.ts",
      "**/drizzle.schema.ts",
      "**/drizzle-test.config.ts",
    ],
    extends: [...tseslint.configs.recommended],
  },
);
