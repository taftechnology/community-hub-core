import { execFile } from "node:child_process";
import { randomBytes, randomUUID } from "node:crypto";
import { mkdtempSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { fileURLToPath } from "node:url";

import { runOpsOperator, runProvisionOwner } from "@community-hub/api/local-seams";
import { deriveState, setMode } from "@community-hub/billing";
import { findOrganisationBySlug } from "@community-hub/tenancy";
import { createRehearsalCerts } from "@community-hub/local-stack/certs";
import { assertPortFree, startPostgres } from "@community-hub/local-stack/compose";
import { startLocalStack, type LocalHostnames } from "@community-hub/local-stack/server";
import { seedBilling } from "@community-hub/local-stack/seed";
import { PROXY_PORT } from "@community-hub/local-stack/proxy";

import { DevFailure, type DevStack } from "./dev-local.js";
import { generateRunIdentity } from "./go.js";
import { LOCAL_ZONE } from "./local-names.js";
import type { Cleanup } from "./rehearse.js";
import type { Out } from "./out.js";
import { serveStatic } from "./static-server.js";
import { createLocalTarget } from "./target.js";

// The real stack for `pnpm dev:local`. Everything here is local: nothing reaches AWS, Stripe or
// any other host. It is reached only by running the command, never by `pnpm gate`.

const REPO_ROOT = fileURLToPath(new URL("../../../", import.meta.url));

/** The shape provision-owner and the operator one-off check for. No such secret exists. */
const LOCAL_SECRET_ARN =
  "arn:aws:secretsmanager:ap-southeast-2:000000000000:secret:local-rehearsal-provision-owner-AbCdEf";

const BASE32 = "ABCDEFGHIJKLMNOPQRSTUVWXYZ234567";

/** A 32-character base32 enrolment code, in the shape the operator grant checks for. */
function enrolmentCode(): string {
  return Array.from(randomBytes(32), (byte) => BASE32.charAt(byte & 0x1f)).join("");
}

/** A vite build of one app, into a temp folder, with the API and sign-in origins set. */
function viteBuild(pkg: string, outDir: string): Promise<void> {
  return new Promise<void>((resolve, reject) => {
    execFile(
      "pnpm",
      [
        "--filter",
        pkg,
        "exec",
        "vite",
        "build",
        "--outDir",
        outDir,
        "--emptyOutDir",
        "--logLevel",
        "error",
      ],
      {
        cwd: REPO_ROOT,
        env: {
          ...process.env,
          VITE_API_ORIGIN: "https://api.localhost",
          VITE_AUTH_ORIGIN: "https://auth.localhost",
        },
        timeout: 300_000,
        maxBuffer: 8 * 1024 * 1024,
      },
      (error) => {
        if (error) {
          reject(new DevFailure("build"));
        } else {
          resolve();
        }
      },
    );
  });
}

function word(result: { stdout: string; stderr: string }): string {
  const text = (result.stdout || result.stderr).trim();
  return /^[a-z_]{1,24}$/.test(text) ? text : "unreadable";
}

export async function startRealDevStack(
  cleanup: Cleanup,
  out: Out,
  hostnames?: Partial<LocalHostnames>,
): Promise<DevStack> {
  // A missing openssl and a busy port are named before anything slow starts.
  const certs = createRehearsalCerts();
  cleanup.add(() => certs.dispose());
  await assertPortFree(PROXY_PORT);

  const postgres = await startPostgres({ certs });
  cleanup.add(() => postgres.stop());
  out.log("postgres: up");

  const adminDir = mkdtempSync(join(tmpdir(), "ch-dev-admin-"));
  const opsDir = mkdtempSync(join(tmpdir(), "ch-dev-ops-"));
  cleanup.add(() => rmSync(adminDir, { recursive: true, force: true }));
  cleanup.add(() => rmSync(opsDir, { recursive: true, force: true }));
  await Promise.all([
    viteBuild("@community-hub/admin", adminDir),
    viteBuild("@community-hub/ops", opsDir),
  ]);
  const admin = await serveStatic(adminDir);
  cleanup.add(() => admin.close());
  out.log("admin and ops: built");

  const stack = await startLocalStack({
    certs,
    postgres,
    adminUpstream: admin.url,
    opsStaticDir: opsDir,
    ...(hostnames === undefined ? {} : { hostnames }),
  });
  cleanup.add(() => stack.stop());

  // A developer who has connected Jellycube wants to see websites, which the staging plan lacks.
  const extra = stack.env.JELLYCUBE === undefined ? [] : ["website.jellycube"];
  await seedBilling(stack.platform, stack.stripe.port, extra);
  out.log("billing: seeded");

  const app = stack.openSql("app");
  const identitySql = stack.openSql("identity");
  const environment = stack.env.COMMUNITY_HUB_ENVIRONMENT;

  // The community owner, through the staging-only set-up code path, as the rehearsal does.
  const identity = generateRunIdentity(LOCAL_ZONE);
  const provisioned = await runProvisionOwner({
    source: { PROVISION_SECRET_ARN: LOCAL_SECRET_ARN },
    readSecret: () =>
      Promise.resolve(
        JSON.stringify({
          organisationSlug: identity.organisationSlug,
          communitySlug: identity.communitySlug,
          email: identity.ownerEmail,
          proof: { setupCode: identity.setupCode },
        }),
      ),
    platform: stack.platform,
    app,
    identity: identitySql,
    kms: stack.kms,
    keyArn: stack.keyArn,
    now: () => new Date(),
    environment,
    proofInboxDomain: stack.env.PROOF_INBOX_DOMAIN,
  });
  if (word(provisioned) !== "created") {
    throw new DevFailure(`provision-failed ${word(provisioned)}`);
  }
  out.log("owner: created");
  const organisation = await findOrganisationBySlug(stack.platform, identity.organisationSlug);
  if (organisation === null) {
    throw new DevFailure("provision-failed organisation");
  }
  const state = deriveState(
    await setMode(stack.platform, organisation.id, "self_serve"),
    new Date(),
  );
  out.log(`billing mode: ${state}`);

  // One ops operator with every platform role, through the one-off's own core.
  const operator = {
    email: `operator-${randomBytes(3).toString("hex")}@${stack.hostnames.ops}`,
    enrolmentCode: enrolmentCode(),
  };
  const granted = await runOpsOperator({
    source: { PROVISION_SECRET_ARN: LOCAL_SECRET_ARN },
    readSecret: () =>
      Promise.resolve(
        JSON.stringify({
          opsOperator: {
            action: "grant",
            email: operator.email,
            roleKeys: ["platform_admin", "platform_security", "platform_support"],
            enrolmentCode: operator.enrolmentCode,
          },
        }),
      ),
    identity: identitySql,
    kms: stack.kms,
    keyArn: stack.keyArn,
    opsRpId: stack.hostnames.ops,
    now: () => new Date(),
    newId: () => randomUUID(),
  });
  if (word(granted) !== "granted") {
    throw new DevFailure(`operator-failed ${word(granted)}`);
  }
  out.log("operator: granted");

  return {
    target: createLocalTarget({
      sink: stack.sink,
      names: Object.values(stack.hostnames),
    }),
    hostnames: { ops: stack.hostnames.ops, admin: stack.hostnames.admin },
    sink: stack.sink,
    trustedCertificates: [
      certs.caCertPem,
      ...Object.values(certs.servers).map((server) => server.cert),
    ],
    operator,
    owner: {
      email: identity.ownerEmail,
      communitySlug: identity.communitySlug,
      setupCode: identity.setupCode ?? "",
    },
  };
}
