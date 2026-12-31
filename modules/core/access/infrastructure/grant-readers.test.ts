import { readdirSync, readFileSync } from "node:fs";
import path from "node:path";
import { fileURLToPath } from "node:url";
import { describe, expect, it } from "vitest";

const REPO_ROOT = path.resolve(path.dirname(fileURLToPath(import.meta.url)), "../../../..");
const SELF = "modules/core/access/infrastructure/grant-readers.test.ts";
const SCAN_ROOTS = ["modules", "apps", "packages"] as const;
const SKIP_DIRS = new Set([".turbo", "dist", "node_modules"]);
const SKIP_PREFIXES = ["packages/db/drizzle/"];

const READER_PATTERN =
  /organisation_role_grants|community_role_grants|user_links|guardian_links|organisationRoleGrants|communityRoleGrants|userLinks|guardianLinks|hasGuardianView/;

type ReaderClass = "decision reader" | "display or data" | "writer" | "schema";

type AllowEntry = {
  readonly classification: ReaderClass;
  readonly reason: string;
};

const ALLOW_LIST: Readonly<Record<string, AllowEntry>> = {
  "modules/core/access/infrastructure/grants.ts": {
    classification: "decision reader",
    reason:
      "loadActor (pin 10a) reads grants for active members only; revokeRole (pin 14) checks active org_owner count; writer for grants and user links.",
  },
  "modules/core/access/infrastructure/holds-permission.ts": {
    classification: "decision reader",
    reason: "holdsPermission (pin 10b) reads grants for active members only.",
  },
  "modules/core/access/infrastructure/permission-holders.ts": {
    classification: "decision reader",
    reason:
      "listPermissionHolders reads organisation grants for active members only, as holdsPermission does, to find who holds one permission.",
  },
  "modules/core/access/infrastructure/holds-any-grant.ts": {
    classification: "decision reader",
    reason: "holdsAnyGrant (pin 10c) reads grants for active members only.",
  },
  "modules/core/access/infrastructure/members-holding-permission.ts": {
    classification: "decision reader",
    reason:
      "listMembersHoldingPermission (recipient candidates) lists grants for active members only, then decides each with holdsPermission.",
  },
  "modules/core/access/infrastructure/community-admin.ts": {
    classification: "decision reader",
    reason: "isCommunityAdmin (pins 10d, 13) reads community_admin grants for active members only.",
  },
  "modules/core/access/infrastructure/second-factor-reset.ts": {
    classification: "decision reader",
    reason:
      "authoriseSecondFactorReset reads actor roles for active members only (pin 10e) and target roles without the status filter (pin 15).",
  },
  "apps/api/src/access-routes.ts": {
    classification: "decision reader",
    reason:
      "allows() (pin 10f) ignores grants whose membership status is not active; loadDirectory keeps every grant and membership status for listing.",
  },
  "apps/api/src/author-names.ts": {
    classification: "display or data",
    reason:
      'Maps user_links author user ids to person names for bulletin and notice display; minors and unresolved links read "Unknown".',
  },
  "apps/api/src/pastoral-notes-routes.ts": {
    classification: "display or data",
    reason:
      "Names the writers of pastoral notes: an active membership with a role grant tells a member from a former one, and user_links gives the contact name; a minor is never named. Access is decided by holdsPermission.",
  },
  "apps/api/src/people-routes.ts": {
    classification: "display or data",
    reason: "Maps user_links actor user ids to person names for person activity display.",
  },
  "modules/core/access/infrastructure/invitations.ts": {
    classification: "writer",
    reason:
      "Writes role grants and user links when an invitation is accepted; its authority check uses loadActor, and it reads user_links for linked-person conflicts.",
  },
  "modules/core/access/infrastructure/member-access.ts": {
    classification: "decision reader",
    reason:
      "memberAccess (ADR 0039) re-checks a parishioner on every call: the user link points to a visible adult and the membership is active. It reads the link only and grants nothing.",
  },
  "modules/core/access/infrastructure/member-app.ts": {
    classification: "display or data",
    reason:
      "readAppMember (ADR 0039) tells an organisation owner or admin whether a contact's account is an app member: the user link in this community, a mobile_app membership and no role grant. It decides nothing about access; the block itself goes through setMemberStatus.",
  },
  "modules/core/access/infrastructure/member-status.ts": {
    classification: "decision reader",
    reason:
      "holdsAnyRole (ADR 0039) reads an account's role grants in the organisation so that a Block or Unblock sent with fromApp refuses a staff account; it writes a denial audit row and grants nothing.",
  },
  "modules/core/access/infrastructure/self-delete.ts": {
    classification: "writer",
    reason:
      "selfDeleteMember (ADR 0040) reads the account's own link in the scoped community, then calls the self-deletion definer function, which deletes that link with the contact.",
  },
  "modules/core/access/infrastructure/delete-blockers.ts": {
    classification: "display or data",
    reason: "Checks user_links to report delete blockers for a person.",
  },
  "modules/core/people/infrastructure/guardian.ts": {
    classification: "display or data",
    reason: "Manages and reads guardian_links within a household for staff-gated endpoints.",
  },
  "modules/core/people/infrastructure/guardian-children.ts": {
    classification: "decision reader",
    reason:
      "A guardian sees and removes only the children their own guardian_links row with view names, read in the same transaction (ADR 0045).",
  },
  "modules/core/people/infrastructure/household.ts": {
    classification: "display or data",
    reason: "Reads guardian_links to list household guardian relationships for staff-gated views.",
  },
  "modules/core/people/infrastructure/household-members.ts": {
    classification: "display or data",
    reason: "Checks guardian_links before moving an adult out of a household.",
  },
  "modules/core/people/infrastructure/person-delete.ts": {
    classification: "display or data",
    reason: "Checks guardian_links for sole-guardian constraints before hiding a person.",
  },
  "modules/core/people/infrastructure/minor-move.ts": {
    classification: "writer",
    reason:
      "moveMinor (spec O1) reads the child's old guardian_links in the same transaction, links the child to the new family's guardian and removes the old links.",
  },
  "modules/core/people/infrastructure/access-facts.ts": {
    classification: "display or data",
    reason: "hasGuardianView has no caller; the first caller adds the status rule.",
  },
  "modules/core/people/public/index.ts": {
    classification: "display or data",
    reason: "Re-export only: hasGuardianView is exposed here but has no caller yet.",
  },
  "modules/core/access/infrastructure/custom-roles.ts": {
    classification: "display or data",
    reason:
      "Only counts community_role_grants for role_in_use before deleting a custom role; it writes no grant, and its authority check uses loadActor.",
  },
  "modules/features/groups/test/fixtures/real-scope.ts": {
    classification: "writer",
    reason: "Test fixture cleanScope deleting guardian_links during test teardown.",
  },
  "modules/core/access/db/schema.ts": {
    classification: "schema",
    reason:
      "Drizzle table definitions for organisation_role_grants, community_role_grants, and user_links.",
  },
  "modules/core/access/module.manifest.ts": {
    classification: "schema",
    reason: "Module manifest data classes for access grant and link tables.",
  },
  "modules/core/people/db/schema.ts": {
    classification: "schema",
    reason: "Drizzle table definition for guardian_links.",
  },
  "modules/core/people/module.manifest.ts": {
    classification: "schema",
    reason: "Module manifest data classes for guardian_links.",
  },
  "packages/db/drizzle.schema.ts": {
    classification: "schema",
    reason: "Aggregated Drizzle schema exports.",
  },
};

function toRel(fullPath: string): string {
  return path.relative(REPO_ROOT, fullPath).split(path.sep).join("/");
}

function walkNonTestTsFiles(dir: string, out: string[] = []): string[] {
  for (const entry of readdirSync(dir, { withFileTypes: true })) {
    if (SKIP_DIRS.has(entry.name)) {
      continue;
    }
    const full = path.join(dir, entry.name);
    const rel = toRel(full);
    if (SKIP_PREFIXES.some((prefix) => rel.startsWith(prefix))) {
      continue;
    }
    if (entry.isDirectory()) {
      walkNonTestTsFiles(full, out);
    } else if (entry.name.endsWith(".ts") && !entry.name.endsWith(".test.ts") && rel !== SELF) {
      out.push(rel);
    }
  }
  return out;
}

describe("grant and link reader allow-list", () => {
  it("b2b pin 11: every non-test file naming grant or link tables matches the classified allow-list", () => {
    const found = SCAN_ROOTS.flatMap((root) => walkNonTestTsFiles(path.join(REPO_ROOT, root)))
      .filter((rel) => READER_PATTERN.test(readFileSync(path.join(REPO_ROOT, rel), "utf8")))
      .sort();

    const expected = Object.keys(ALLOW_LIST).sort();
    expect(found).toEqual(expected);

    for (const entry of Object.values(ALLOW_LIST)) {
      expect(entry.reason.trim().length).toBeGreaterThan(0);
    }
  });

  it("b2b pin 35: a new caller of hasGuardianView must be classified", () => {
    expect(READER_PATTERN.test('import { hasGuardianView } from "@community-hub/people";')).toBe(
      true,
    );

    const found = SCAN_ROOTS.flatMap((root) => walkNonTestTsFiles(path.join(REPO_ROOT, root)))
      .filter((rel) => /hasGuardianView/.test(readFileSync(path.join(REPO_ROOT, rel), "utf8")))
      .sort();

    expect(found).toEqual([
      "modules/core/people/infrastructure/access-facts.ts",
      "modules/core/people/public/index.ts",
    ]);
    for (const rel of found) {
      expect(ALLOW_LIST[rel]).toBeDefined();
    }
  });
});
