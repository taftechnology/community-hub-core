import { readdirSync, readFileSync, statSync } from "node:fs";
import path from "node:path";
import { fileURLToPath } from "node:url";
import { describe, expect, it } from "vitest";

const SRC = path.dirname(fileURLToPath(import.meta.url));
const FILES_DIR = path.join(SRC, "files");
const FILES_SDK = [
  "@aws-sdk/client-s3",
  "@aws-sdk/s3-presigned-post",
  "@aws-sdk/s3-request-presigner",
  "@aws-sdk/client-cloudfront",
];

function sources(dir: string): string[] {
  return readdirSync(dir).flatMap((name) => {
    const full = path.join(dir, name);
    if (statSync(full).isDirectory()) {
      return sources(full);
    }
    return full.endsWith(".ts") ? [full] : [];
  });
}

/** The imports that name a package, in any of the static and dynamic forms. */
export function importsOf(text: string, packageName: string): boolean {
  const escaped = packageName.replace(/[/.-]/g, (c) => `\\${c}`);
  return new RegExp(
    `(from\\s+|import\\s*\\(\\s*|require\\s*\\(\\s*|import\\s+)["']${escaped}["']`,
  ).test(text);
}

describe("S3 and CloudFront SDK imports", () => {
  it("are confined to apps/api/src/files/", () => {
    const offenders = sources(SRC)
      .filter((file) => !file.startsWith(FILES_DIR + path.sep))
      .filter((file) => !file.endsWith("aws-sdk-imports.test.ts"))
      .filter((file) => {
        const text = readFileSync(file, "utf8");
        return FILES_SDK.some((name) => importsOf(text, name));
      })
      .map((file) => path.relative(SRC, file));
    expect(offenders).toEqual([]);
  });

  it("the scan sees an import in the files folder, so it cannot pass by finding nothing", () => {
    const inside = sources(FILES_DIR).filter((file) =>
      FILES_SDK.some((name) => importsOf(readFileSync(file, "utf8"), name)),
    );
    expect(inside.length).toBeGreaterThanOrEqual(2);
  });

  it("recognises the import forms it scans for", () => {
    expect(importsOf('import { S3Client } from "@aws-sdk/client-s3";', "@aws-sdk/client-s3")).toBe(
      true,
    );
    expect(importsOf('const m = await import("@aws-sdk/client-s3");', "@aws-sdk/client-s3")).toBe(
      true,
    );
    expect(importsOf('import "@aws-sdk/client-s3";', "@aws-sdk/client-s3")).toBe(true);
    expect(importsOf('import x from "@aws-sdk/client-kms";', "@aws-sdk/client-s3")).toBe(false);
  });
});
