import { readFileSync } from "node:fs";
import path from "node:path";
import { pathToFileURL } from "node:url";
import { fileURLToPath } from "node:url";

import { describe, expect, it } from "vitest";

const ROOT = path.resolve(path.dirname(fileURLToPath(import.meta.url)), "../../..");
const read = (relative: string) => readFileSync(path.join(ROOT, relative), "utf8");

// These are the texts on `main`. The local stack holds an in-memory KMS and
// talks to a TLS Postgres, so it is tempting to widen a test-file rule. Spec
// D5 says no: a change here is a change to security lint scope and needs its
// own spec.
const IS_TEST_FILE = `export function isTestFile(filename) {
  const normalized = filename.replaceAll("\\\\", "/");
  return (
    /\\.test\\.ts$/.test(normalized) ||
    /\\/tests?\\//.test(normalized) ||
    /\\/src\\/testing\\.ts$/.test(normalized) ||
    /\\/modules\\/core\\/access\\/infrastructure\\/testing\\.ts$/.test(normalized)
  );
}`;

const IGNORES = [
  `    ignores: [
      "**/dist/**",
      "**/node_modules/**",
      "**/.turbo/**",
      "**/coverage/**",
      "**/fixtures/**",
    ],`,
  `    ignores: [
      "**/*.test.ts",
      "**/*.test.tsx",
      "**/*.test-d.ts",
      "**/src/testing.ts",
      "modules/core/access/infrastructure/testing.ts",
      "**/vitest.config.ts",
      "**/vitest.integration.config.ts",
      "**/global-setup.ts",
      "**/migrate-test.ts",
      "**/schema-test.ts",
      "**/drizzle.config.ts",
      "**/drizzle.schema.ts",
      "**/drizzle-test.config.ts",
      "tooling/eslint-plugin-community-hub/**",
    ],`,
];

describe("lint scope is unchanged by the local stack", () => {
  it("pins the isTestFile source", () => {
    const source = read("tooling/eslint-plugin-community-hub/lib/ast.js");
    const start = source.indexOf("export function isTestFile");
    const end = source.indexOf("\n}\n", start) + 2;
    expect(source.slice(start, end)).toBe(IS_TEST_FILE);
  });

  it("pins the eslint ignores", () => {
    const source = read("eslint.config.js");
    const blocks = [...source.matchAll(/^ {4}ignores: \[[\s\S]*?\n {4}\],/gm)].map((m) => m[0]);
    expect(blocks).toEqual(IGNORES);
  });

  it("does not treat local-stack sources as test files", async () => {
    const { isTestFile } = (await import(
      pathToFileURL(path.join(ROOT, "tooling/eslint-plugin-community-hub/lib/ast.js")).href
    )) as { isTestFile: (filename: string) => boolean };
    for (const file of ["src/kms.ts", "src/mail-sink.ts", "src/proxy.ts", "src/certs.ts"]) {
      expect(isTestFile(path.join(ROOT, "tooling/local-stack", file)), file).toBe(false);
    }
    expect(isTestFile(path.join(ROOT, "tooling/local-stack/src/kms.test.ts"))).toBe(true);
  });

  it("does not import the crypto testing adapter or the plaintext database", () => {
    for (const file of ["kms.ts", "mail-sink.ts", "proxy.ts", "certs.ts", "compose.ts"]) {
      const source = readFileSync(
        path.join(path.dirname(fileURLToPath(import.meta.url)), file),
        "utf8",
      );
      expect(source, file).not.toMatch(
        /crypto\/testing|createLocalKmsPort|createPlaintext|plaintext\.js/,
      );
    }
  });
});
