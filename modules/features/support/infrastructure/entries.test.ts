import { describe, expect, it } from "vitest";

import * as ops from "../ops/index.js";
import * as tenant from "../public/index.js";

// The tenant-facing entry must not carry any function that acts as an operator. Tenant code could
// otherwise read a request with no passkey and no operator event, or remove text as an operator and
// skip the ownership check (ADR 0032).

describe("the support module entries", () => {
  it("the public entry exports no operator function and no operator removal", () => {
    const names = Object.keys(tenant);
    expect(names.filter((name) => /operator/i.test(name))).toEqual([]);
    expect(names).not.toContain("removeText");
    expect(names).toContain("removeStaffText");
  });

  it("the ops entry carries the operator functions", () => {
    expect(Object.keys(ops).sort()).toEqual(
      expect.arrayContaining([
        "inboxFind",
        "inboxList",
        "locateRequest",
        "operatorAddMessage",
        "operatorCloseRequest",
        "operatorGetRequest",
        "operatorRemoveText",
      ]),
    );
  });
});
