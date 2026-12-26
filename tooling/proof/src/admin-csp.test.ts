import { buildLocalEnv } from "@community-hub/local-stack/server";
import { describe, expect, it } from "vitest";

import { adminContentSecurityPolicy, localPolicy } from "./admin-csp.js";

const line = (policy: string) => `locals {\n  content_security_policy = "${policy}"\n}\n`;
const HOSTS =
  "https://au.api.${var.zone_name} https://auth.au.${var.zone_name} ${var.upload_origin}";
const IMAGES = "${var.public_files_origin}";

describe("the rehearsal admin's content security policy", () => {
  it("is the Terraform module's policy, with the local origins for the hosted ones", () => {
    expect(adminContentSecurityPolicy()).toBe(
      "default-src 'self'; base-uri 'self'; object-src 'none'; frame-ancestors 'none'; script-src 'self'; style-src 'self'; img-src 'self' blob: https://files.invalid; font-src 'self'; connect-src 'self' https://api.localhost https://auth.localhost http://127.0.0.1:*",
    );
  });

  it("lets local pictures load from the address the local API gives them", () => {
    const { env } = buildLocalEnv({
      postgresPort: 5432,
      database: "community_hub",
      passwords: { app: "a", identity: "b", platform: "c" },
    });
    expect(localPolicy(line(`img-src ${IMAGES}; connect-src ${HOSTS}`))).toContain(
      `img-src ${env.FILES?.publicBaseUrl};`,
    );
  });

  it("follows a change in the module", () => {
    expect(localPolicy(line(`media-src 'none'; connect-src ${HOSTS}`))).toBe(
      "media-src 'none'; connect-src https://api.localhost https://auth.localhost http://127.0.0.1:*",
    );
  });

  it("refuses a module whose policy it cannot read", () => {
    expect(() => localPolicy("locals {}\n")).toThrow("no content_security_policy");
  });

  it("refuses a value it has no local origin for", () => {
    expect(() => localPolicy(line(`img-src \${var.media_origin}; connect-src ${HOSTS}`))).toThrow(
      "no local value",
    );
  });
});
