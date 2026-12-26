import { execFile } from "node:child_process";
import { randomUUID } from "node:crypto";
import { mkdtempSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { fileURLToPath } from "node:url";

import { runProvisionOwner } from "@community-hub/api/local-seams";
import { deriveState, setMode } from "@community-hub/billing";
import { findOrganisationBySlug, recordStripeEmailsOff } from "@community-hub/tenancy";
import { createRehearsalCerts } from "@community-hub/local-stack/certs";
import { assertPortFree, startPostgres } from "@community-hub/local-stack/compose";
import { startLocalStack } from "@community-hub/local-stack/server";
import { seedBilling } from "@community-hub/local-stack/seed";
import { PROXY_PORT } from "@community-hub/local-stack/proxy";

import type { Cleanup, RehearsalStack } from "./rehearse.js";
import type { RunIdentity } from "./go.js";
import type { Out } from "./out.js";
import { LOCAL_ZONE } from "./local-names.js";
import { serveStatic } from "./static-server.js";
import { createLocalTarget } from "./target.js";

// The real stack for `pnpm proof rehearse`. Everything here is local: nothing reaches AWS, Stripe
// or any other host. It is reached only by the live run, not by `pnpm gate`.

const REPO_ROOT = fileURLToPath(new URL("../../../", import.meta.url));

/** The shape provision-owner checks for. No such secret exists: the reader below answers for it. */
const LOCAL_PROVISION_ARN =
  "arn:aws:secretsmanager:ap-southeast-2:000000000000:secret:local-rehearsal-provision-owner-AbCdEf";

/** The admin build, with the API and sign-in origins set to the local names, in a temp folder. */
async function buildAdmin(outDir: string): Promise<void> {
  await new Promise<void>((resolve, reject) => {
    execFile(
      "pnpm",
      [
        "--filter",
        "@community-hub/admin",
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
          reject(new Error("the admin build failed"));
        } else {
          resolve();
        }
      },
    );
  });
}

export async function startRealStack(cleanup: Cleanup, out: Out): Promise<RehearsalStack> {
  // A missing openssl and a busy port are named before anything slow starts.
  const certs = createRehearsalCerts();
  cleanup.add(() => certs.dispose());
  await assertPortFree(PROXY_PORT);

  const postgres = await startPostgres({ certs });
  cleanup.add(() => postgres.stop());
  out.log("postgres: up");

  const adminDir = mkdtempSync(join(tmpdir(), "ch-rehearse-admin-"));
  cleanup.add(() => rmSync(adminDir, { recursive: true, force: true }));
  await buildAdmin(adminDir);
  const admin = await serveStatic(adminDir);
  cleanup.add(() => admin.close());
  out.log("admin: built");

  const stack = await startLocalStack({ certs, postgres, adminUpstream: admin.url });
  cleanup.add(() => stack.stop());

  await seedBilling(stack.platform, stack.stripe.port);
  out.log("billing: seeded");

  const app = stack.openSql("app");
  const identitySql = stack.openSql("identity");

  return {
    target: createLocalTarget({
      sink: stack.sink,
      publicObjects: stack.bucket.store.publicObjects,
      checkoutLineItems: (id) => stack.stripe.port.checkoutSessionLineItems(id),
    }),
    inputs: {
      accountId: "",
      zone: LOCAL_ZONE,
      apiUrl: `https://${stack.hostnames.api}`,
      adminUrl: `https://${stack.hostnames.admin}`,
      inboxBucket: "",
    },
    async provision(identity: RunIdentity): Promise<string> {
      const result = await runProvisionOwner({
        source: { PROVISION_SECRET_ARN: LOCAL_PROVISION_ARN },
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
        environment: stack.env.COMMUNITY_HUB_ENVIRONMENT,
        proofInboxDomain: stack.env.PROOF_INBOX_DOMAIN,
      });
      const word = (result.stdout || result.stderr).trim();
      return /^[a-z_]{1,24}$/.test(word) ? word : "unreadable";
    },
    async setSelfServe(organisationSlug: string): Promise<string> {
      const organisation = await findOrganisationBySlug(stack.platform, organisationSlug);
      if (organisation === null) {
        return "organisation";
      }
      const updated = await setMode(stack.platform, organisation.id, "self_serve");
      return deriveState(updated, new Date());
    },
    async addSecondParish(organisationSlug: string, communitySlug: string): Promise<void> {
      await stack.addCommunity({ organisationSlug, communitySlug, name: "Second Parish" });
    },
    giving: {
      async recordStripeEmailsOff(communityId: string): Promise<void> {
        // No operator is signed in locally. The record's id refers to nothing.
        const made = await recordStripeEmailsOff(stack.platform, {
          communityId,
          operatorUserId: randomUUID(),
          now: new Date(),
        });
        if (!made.ok) {
          throw new Error(`the Stripe emails record was refused: ${made.error}`);
        }
      },
      async refundInStripe(sessionId: string, cents: number): Promise<void> {
        await stack.giving.refundInStripe(sessionId, cents);
        await stack.giving.idle();
      },
    },
    emailCounts: () => stack.sink.counts(),
  };
}
