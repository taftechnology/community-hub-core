import { FORM_FIELD_TYPES } from "@community-hub/contracts/forms";
import { FIELD_TYPES } from "@community-hub/forms";
import { describe, expect, it } from "vitest";

import { createDeferredTracker } from "./deferred.js";
import { formsPublicRoutes, type FormsPublicDeps } from "./forms-public-routes.js";
import { PUBLIC_FORMS_SCHEMA, PUBLIC_FORMS_SUBMIT } from "./gate.js";

describe("public forms routes, without a database", () => {
  it("keeps the contract's field type list equal to the domain's, in order, so the two cannot drift", () => {
    expect([...FORM_FIELD_TYPES]).toEqual([...FIELD_TYPES]);
  });

  it("declares exactly the two public routes, billing-exempt, with the body cap only on the write (pin 90)", () => {
    const routes = formsPublicRoutes({
      deferred: createDeferredTracker(),
      config: { turnstileSecret: undefined, limiterKey: undefined },
    } as unknown as FormsPublicDeps);
    expect(
      routes.map((r) => [r.method, r.pattern, r.surface, r.billing, r.largeBody ?? null]),
    ).toEqual([
      ["GET", PUBLIC_FORMS_SCHEMA, "tenant", "exempt", null],
      ["POST", PUBLIC_FORMS_SUBMIT, "tenant", "exempt", "forms"],
    ]);
  });
});
