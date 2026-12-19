import type { KmsPort } from "@community-hub/crypto";
import { disableReviewAccount, IdentityError, setReviewAccount } from "@community-hub/identity";
import { beforeEach, describe, expect, it, vi } from "vitest";

import { runReviewAccount, type ReviewAccountDeps } from "./review-account.js";

vi.mock("@community-hub/identity", async (importOriginal) => ({
  ...(await importOriginal()),
  setReviewAccount: vi.fn(),
  disableReviewAccount: vi.fn(),
}));

const mSet = vi.mocked(setReviewAccount);
const mDisable = vi.mocked(disableReviewAccount);
const mFind = vi.fn<ReviewAccountDeps["findCommunity"]>();
const mAudit = vi.fn<ReviewAccountDeps["audit"]>();
const COMMUNITY = "11111111-1111-4111-8111-111111111111";
const OTHER = "99999999-9999-4999-8999-999999999999";
const ORG = "22222222-2222-4222-8222-222222222222";
const NOW = new Date("2026-12-17T12:00:00.000Z");
const SET = {
  REVIEW_ACTION: "set",
  REVIEW_APP_KEY: "parish-hub-au",
  REVIEW_COMMUNITY_ID: COMMUNITY,
  REVIEW_COMMUNITY_SLUG: "demo-parish",
  REVIEW_EMAIL: "reviewer.synthetic@example.test",
  REVIEW_CODE: "424242",
};

function deps(source: NodeJS.ProcessEnv): ReviewAccountDeps {
  return {
    source,
    identity: {} as ReviewAccountDeps["identity"],
    kms: {} as KmsPort,
    keyArn: "arn:aws:kms:ap-southeast-2:123456789012:key/mrk-00000000000000000000000000000000",
    now: () => NOW,
    findCommunity: mFind,
    audit: mAudit,
  };
}

describe("runReviewAccount", () => {
  beforeEach(() => {
    mSet.mockReset();
    mSet.mockResolvedValue(undefined);
    mDisable.mockReset();
    mDisable.mockResolvedValue(true);
    mFind.mockReset();
    mFind.mockResolvedValue({ id: COMMUNITY, organisationId: ORG });
    mAudit.mockReset();
    mAudit.mockResolvedValue(undefined);
  });

  it("sets the account for the named community, audits it and prints the one word", async () => {
    const result = await runReviewAccount(deps(SET));
    expect(result).toEqual({ exitCode: 0, stdout: "set\n", stderr: "" });
    expect(mSet).toHaveBeenCalledWith(expect.anything(), expect.anything(), expect.any(String), {
      appKey: "parish-hub-au",
      communityId: COMMUNITY,
      email: SET.REVIEW_EMAIL,
      code: "424242",
      now: NOW,
    });
    expect(mAudit).toHaveBeenCalledWith(
      { orgId: ORG, communityId: COMMUNITY },
      "identity.review_account.set",
    );
  });

  it("refuses when the id and the slug name different communities, and changes nothing", async () => {
    mFind.mockResolvedValue({ id: OTHER, organisationId: ORG });
    const result = await runReviewAccount(deps(SET));
    expect(result).toEqual({ exitCode: 1, stdout: "", stderr: "refused\n" });
    expect(mSet).not.toHaveBeenCalled();
    expect(mAudit).not.toHaveBeenCalled();
  });

  it("refuses an unknown slug", async () => {
    mFind.mockResolvedValue(null);
    const result = await runReviewAccount(deps(SET));
    expect(result).toEqual({ exitCode: 1, stdout: "", stderr: "refused\n" });
    expect(mSet).not.toHaveBeenCalled();
  });

  it("refuses a code that is not six digits, a missing value or a malformed id as env, and touches nothing", async () => {
    const bad: NodeJS.ProcessEnv[] = [
      { ...SET, REVIEW_CODE: "12345" },
      { ...SET, REVIEW_CODE: "12345a" },
      { ...SET, REVIEW_CODE: undefined },
      { ...SET, REVIEW_EMAIL: undefined },
      { ...SET, REVIEW_COMMUNITY_ID: "not-a-uuid" },
      { ...SET, REVIEW_COMMUNITY_SLUG: undefined },
      { ...SET, REVIEW_APP_KEY: "Bad Key" },
      { ...SET, REVIEW_ACTION: "other" },
      {},
    ];
    for (const source of bad) {
      expect(await runReviewAccount(deps(source))).toEqual({
        exitCode: 1,
        stdout: "",
        stderr: "env\n",
      });
    }
    expect(mFind).not.toHaveBeenCalled();
    expect(mSet).not.toHaveBeenCalled();
  });

  it("disables the account for the named community and audits it", async () => {
    const disable: NodeJS.ProcessEnv = { ...SET, REVIEW_ACTION: "disable" };
    delete disable.REVIEW_EMAIL;
    delete disable.REVIEW_CODE;
    const result = await runReviewAccount(deps(disable));
    expect(result).toEqual({ exitCode: 0, stdout: "disabled\n", stderr: "" });
    expect(mDisable).toHaveBeenCalledWith(expect.anything(), {
      appKey: "parish-hub-au",
      now: NOW,
    });
    expect(mAudit).toHaveBeenCalledWith(
      { orgId: ORG, communityId: COMMUNITY },
      "identity.review_account.disabled",
    );
  });

  it("refuses to disable an app with no account, and a mismatched community", async () => {
    const disable = { ...SET, REVIEW_ACTION: "disable" };
    mDisable.mockResolvedValue(false);
    expect(await runReviewAccount(deps(disable))).toEqual({
      exitCode: 1,
      stdout: "",
      stderr: "refused\n",
    });
    mDisable.mockClear();
    mFind.mockResolvedValue({ id: OTHER, organisationId: ORG });
    expect((await runReviewAccount(deps(disable))).stderr).toBe("refused\n");
    expect(mDisable).not.toHaveBeenCalled();
  });

  it("prints refused when the identity module refuses, and a failure word otherwise, never the values", async () => {
    mSet.mockRejectedValueOnce(new IdentityError("invalid_input"));
    expect((await runReviewAccount(deps(SET))).stderr).toBe("refused\n");
    mSet.mockRejectedValueOnce(new Error(`boom ${SET.REVIEW_EMAIL} ${SET.REVIEW_CODE}`));
    const result = await runReviewAccount(deps(SET));
    expect(result).toEqual({ exitCode: 1, stdout: "", stderr: "fail\n" });
    expect(JSON.stringify(result)).not.toContain("example.test");
    expect(JSON.stringify(result)).not.toContain("424242");
  });
});
