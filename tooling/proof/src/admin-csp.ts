import { readFileSync } from "node:fs";

// The hosted admin's content security policy, read from the Terraform module that sets it, so that
// the local admin refuses what staging refuses. Only the origins differ, and each is substituted.

const MODULE = new URL("../../../infra/modules/aws-admin-static/main.tf", import.meta.url);

/** The hosted origin as the module writes it, and what the local stack uses in its place. */
const LOCAL_ORIGINS: ReadonlyArray<readonly [string, string]> = [
  ["https://au.api.${var.zone_name}", "https://api.localhost"],
  ["https://auth.au.${var.zone_name}", "https://auth.localhost"],
  // The bucket stand-in listens on a loopback port that is picked after the admin server starts.
  ["${var.upload_origin}", "http://127.0.0.1:*"],
  // The local API's public files address (tooling/local-stack). Nothing answers there, so a saved
  // picture does not load locally, but the policy is not what refuses it.
  ["${var.public_files_origin}", "https://files.invalid"],
];

export function localPolicy(terraform: string): string {
  const hosted = /^\s*content_security_policy\s*=\s*"([^"]*)"\s*$/m.exec(terraform)?.[1];
  if (hosted === undefined) {
    throw new Error("no content_security_policy string in the admin module");
  }
  const local = LOCAL_ORIGINS.reduce(
    (policy, [from, to]) => policy.replaceAll(from, () => to),
    hosted,
  );
  if (local.includes("${")) {
    throw new Error("the admin's policy has a Terraform value with no local value");
  }
  return local;
}

export function adminContentSecurityPolicy(): string {
  return localPolicy(readFileSync(MODULE, "utf8"));
}
