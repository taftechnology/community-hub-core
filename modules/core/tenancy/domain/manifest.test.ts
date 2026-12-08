import { describe, expect, it } from "vitest";

import tenancyModule from "../module.manifest.js";

describe("core.tenancy manifest", () => {
  it("declares every column with its class and nothing else", () => {
    expect(tenancyModule).toEqual({
      key: "core.tenancy",
      version: 1,
      requires: [],
      publishes: [],
      subscribes: [],
      ports: [],
      permissions: [
        "ops.directory.view",
        "ops.communities.view",
        "ops.communities.create",
        "ops.communities.edit",
        "ops.community_types.manage",
        "ops.communities.lifecycle",
        "ops.second_factor.reset",
        "ops.second_factor.setup_code",
        "ops.operators.view",
        "ops.operators.manage",
        "ops.operators.recover",
        "ops.audit.view",
      ],
      dataClasses: {
        "organisations.id": "internal",
        "organisations.slug": "internal",
        "organisations.region": "internal",
        "organisations.kind": "internal",
        "communities.id": "internal",
        "communities.organisation_id": "internal",
        "communities.slug": "internal",
        "communities.region": "internal",
        "organisations.name": "internal",
        "communities.name": "public",
        "communities.type_key": "public",
        "communities.vertical_pack": "internal",
        "communities.suspended_at": "internal",
        "communities.suspended_reason": "internal",
        "community_types.key": "public",
        "community_types.label": "public",
        "community_types.default_vertical_pack": "internal",
        "community_types.created_at": "internal",
        "community_suspension_events.id": "internal",
        "community_suspension_events.community_id": "internal",
        "community_suspension_events.action": "internal",
        "community_suspension_events.reason": "internal",
        "community_suspension_events.operator_user_id": "internal",
        "community_suspension_events.occurred_at": "internal",
      },
    });
  });
});
