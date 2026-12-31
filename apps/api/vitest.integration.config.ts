import path from "node:path";
import { fileURLToPath } from "node:url";
import { defineConfig } from "vitest/config";

const root = path.dirname(fileURLToPath(import.meta.url));
const plaintext = path.resolve(root, "../../packages/db/src/plaintext.ts");
const cryptoTesting = path.resolve(root, "../../packages/crypto/src/testing.ts");
const accessTesting = path.resolve(root, "../../modules/core/access/infrastructure/testing.ts");
const websiteModuleTesting = path.resolve(
  root,
  "../../modules/features/website/test/fixtures/fake-provider.ts",
);
const websiteTesting = path.resolve(root, "../../adapters/website-jellycube/src/testing.ts");

export default defineConfig({
  resolve: {
    alias: {
      "@community-hub/db/plaintext": plaintext,
      "@community-hub/crypto/testing": cryptoTesting,
      "@community-hub/access/testing": accessTesting,
      "@community-hub/website/testing": websiteModuleTesting,
      "@community-hub/website-jellycube/testing": websiteTesting,
    },
  },
  test: {
    alias: {
      "@community-hub/db/plaintext": plaintext,
      "@community-hub/crypto/testing": cryptoTesting,
      "@community-hub/access/testing": accessTesting,
      "@community-hub/website/testing": websiteModuleTesting,
      "@community-hub/website-jellycube/testing": websiteTesting,
    },
    include: ["src/**/*.integration.test.ts"],
    globalSetup: path.resolve(root, "../../packages/db/test/global-setup.ts"),
    fileParallelism: false,
  },
});
