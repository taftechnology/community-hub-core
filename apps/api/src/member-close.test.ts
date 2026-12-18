import type { KmsPort } from "@community-hub/crypto";
import { closeAccount, IdentityError, isLiveOperator } from "@community-hub/identity";
import { beforeEach, describe, expect, it, vi } from "vitest";

import { runMemberClose, type MemberCloseDeps } from "./member-close.js";

vi.mock("@community-hub/identity", async (importOriginal) => ({
  ...(await importOriginal()),
  closeAccount: vi.fn(),
  isLiveOperator: vi.fn(),
}));

const mClose = vi.mocked(closeAccount);
const mOperator = vi.mocked(isLiveOperator);
const mInUse = vi.fn<(userId: string) => Promise<boolean>>();
const ID = "11111111-1111-4111-8111-111111111111";
const NOW = new Date("2026-12-17T12:00:00.000Z");

function deps(source: NodeJS.ProcessEnv): MemberCloseDeps {
  return {
    source,
    identity: {} as MemberCloseDeps["identity"],
    kms: {} as KmsPort,
    keyArn: "arn:aws:kms:ap-southeast-2:123456789012:key/mrk-00000000000000000000000000000000",
    now: () => NOW,
    accountInUse: mInUse,
  };
}

describe("runMemberClose", () => {
  beforeEach(() => {
    mClose.mockReset();
    mOperator.mockReset();
    mOperator.mockResolvedValue(false);
    mInUse.mockReset();
    mInUse.mockResolvedValue(false);
  });

  it("closes the account and prints the one word", async () => {
    mClose.mockResolvedValue(undefined);
    const result = await runMemberClose(deps({ MEMBER_CLOSE_ACCOUNT_ID: ID }));
    expect(result).toEqual({ exitCode: 0, stdout: "closed\n", stderr: "" });
    expect(mClose).toHaveBeenCalledWith(expect.anything(), expect.anything(), expect.any(String), {
      userId: ID,
      now: NOW,
    });
  });

  it("refuses a missing or malformed id as env, and touches nothing", async () => {
    for (const source of [{}, { MEMBER_CLOSE_ACCOUNT_ID: "not-a-uuid" }]) {
      const result = await runMemberClose(deps(source));
      expect(result).toEqual({ exitCode: 1, stdout: "", stderr: "env\n" });
    }
    expect(mClose).not.toHaveBeenCalled();
  });

  it("refuses an account with a live operator grant, and closes nothing", async () => {
    mOperator.mockResolvedValue(true);
    const result = await runMemberClose(deps({ MEMBER_CLOSE_ACCOUNT_ID: ID }));
    expect(result).toEqual({ exitCode: 1, stdout: "", stderr: "refused\n" });
    expect(mClose).not.toHaveBeenCalled();
  });

  it("refuses an account another organisation still uses, and closes nothing", async () => {
    mInUse.mockResolvedValue(true);
    const result = await runMemberClose(deps({ MEMBER_CLOSE_ACCOUNT_ID: ID }));
    expect(result).toEqual({ exitCode: 1, stdout: "", stderr: "refused\n" });
    expect(mInUse).toHaveBeenCalledWith(ID);
    expect(mClose).not.toHaveBeenCalled();
  });

  it("asks whether the account is used before it closes it", async () => {
    mClose.mockResolvedValue(undefined);
    await runMemberClose(deps({ MEMBER_CLOSE_ACCOUNT_ID: ID }));
    expect(mInUse.mock.invocationCallOrder[0]).toBeLessThan(
      mClose.mock.invocationCallOrder[0] ?? 0,
    );
  });

  it("maps an identity refusal to refused and any other failure to a fixed word, echoing nothing", async () => {
    mClose.mockRejectedValueOnce(new IdentityError("invalid_input"));
    expect((await runMemberClose(deps({ MEMBER_CLOSE_ACCOUNT_ID: ID }))).stderr).toBe("refused\n");
    mClose.mockRejectedValueOnce(new Error(`boom for ${ID}`));
    const result = await runMemberClose(deps({ MEMBER_CLOSE_ACCOUNT_ID: ID }));
    expect(result.exitCode).toBe(1);
    expect(result.stderr).not.toContain(ID);
    expect(result.stderr).toMatch(/^[a-z ]+[A-Z0-9]*\n$/);
  });
});
