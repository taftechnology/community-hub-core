import { afterEach, describe, expect, it } from "vitest";

import { readCommunitySlug } from "./cli.js";
import { clearKnownValues, refusedKinds } from "./filter.js";
import { InvalidCommunitySlug } from "./live.js";

const SLUG = "proof-0a1b2c3d";

afterEach(() => {
  clearKnownValues();
});

describe("readCommunitySlug", () => {
  it("takes PROOF_COMMUNITY_SLUG without asking", async () => {
    const asked: string[] = [];
    const slug = await readCommunitySlug({ PROOF_COMMUNITY_SLUG: SLUG }, async (question) => {
      asked.push(question);
      return "";
    });
    expect(slug).toBe(SLUG);
    expect(asked).toEqual([]);
  });

  it("asks at a hidden prompt when the variable is missing or empty", async () => {
    const asked: string[] = [];
    const ask = async (question: string) => {
      asked.push(question);
      return SLUG;
    };
    expect(await readCommunitySlug({}, ask)).toBe(SLUG);
    expect(await readCommunitySlug({ PROOF_COMMUNITY_SLUG: "" }, ask)).toBe(SLUG);
    expect(asked).toEqual([
      "Community slug (from provision-owner): ",
      "Community slug (from provision-owner): ",
    ]);
  });

  it("refuses a slug of the wrong shape, from either source, with a named error", async () => {
    await expect(
      readCommunitySlug({ PROOF_COMMUNITY_SLUG: "my-parish" }, async () => ""),
    ).rejects.toBeInstanceOf(InvalidCommunitySlug);
    await expect(readCommunitySlug({}, async () => "proof-xyz")).rejects.toBeInstanceOf(
      InvalidCommunitySlug,
    );
  });

  it("makes the slug known to the output filter, so it can never be printed", async () => {
    expect(refusedKinds(`opened ${SLUG}`)).not.toContain("community-slug");
    await readCommunitySlug({ PROOF_COMMUNITY_SLUG: SLUG }, async () => "");
    expect(refusedKinds(`opened ${SLUG}`)).toContain("community-slug");
  });

  it("does not make a refused value known", async () => {
    await expect(readCommunitySlug({}, async () => "nope")).rejects.toThrow();
    expect(refusedKinds("nope")).toEqual([]);
  });
});
