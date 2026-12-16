import { describe, expect, it } from "vitest";

import { PERSON_ACTIVITY_KINDS as CONTRACT_KINDS } from "@community-hub/contracts/people";
import { PERSON_ACTIVITY_KINDS as STORAGE_KINDS } from "@community-hub/people";

// The contract deliberately refuses the two guardian kinds: they never show on an adult's history.
const GUARDIAN_KINDS = ["guardian_linked", "guardian_unlinked"];

describe("person activity kinds", () => {
  it("the contract list equals the storage list minus exactly the two guardian kinds", () => {
    expect([...CONTRACT_KINDS].sort()).toEqual(
      [...STORAGE_KINDS].filter((kind) => !GUARDIAN_KINDS.includes(kind)).sort(),
    );
    for (const kind of GUARDIAN_KINDS) {
      expect(STORAGE_KINDS as readonly string[]).toContain(kind);
    }
  });
});
