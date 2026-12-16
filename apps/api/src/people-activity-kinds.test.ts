import { describe, expect, it } from "vitest";

import { PERSON_ACTIVITY_KINDS as CONTRACT_KINDS } from "@community-hub/contracts/people";
import { PERSON_ACTIVITY_KINDS as STORAGE_KINDS } from "@community-hub/people";

describe("person activity kinds", () => {
  it("the contract list and the storage list are equal", () => {
    expect([...CONTRACT_KINDS].sort()).toEqual([...STORAGE_KINDS].sort());
  });
});
