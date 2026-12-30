import { readFileSync } from "node:fs";

import { describe, expect, it } from "vitest";

import {
  activatedResponse,
  OPS_BILLING_ERROR_CODES,
  opsBillingErrorResponse,
  opsBillingOrganisationApplyTaxRateBody,
  opsBillingOrganisationGetBody,
  opsBillingOrganisationGetResponse,
  opsBillingOrganisationSetupFeePaidBody,
  opsBillingPricesChangeBody,
  opsBillingPricesCreateBody,
  opsBillingPricesListBody,
  opsBillingPricesSyncBody,
  opsBillingPricesSyncRecordBody,
  opsBillingPricesTagBody,
  opsBillingSettingsChangeBody,
  opsBillingSettingsGetBody,
  opsBillingOptionsBody,
  opsBillingPricesListResponse,
  OPERATOR_ACTION_LABELS,
  OPERATOR_ROLE_KEYS,
  operatorActionLabel,
  opsAuditEventsBody,
  opsAuditEventsResponse,
  opsOperatorErrorResponse,
  opsOperatorFindBody,
  opsOperatorFindResponse,
  opsOperatorGrantBody,
  opsOperatorGrantResponse,
  opsOperatorRecoverBody,
  opsOperatorRecoverResponse,
  opsOperatorRevokeBody,
  opsOperatorsListBody,
  opsOperatorsListResponse,
  opsOperatorsOptionsBody,
  directoryResponse,
  enrolmentStartBody,
  enrolmentStatusResponse,
  enrolmentVerifyBody,
  expiresInResponse,
  opsActivatedResponse,
  opsCommunityCreateBody,
  opsCommunityCreateOptionsBody,
  opsCommunityCreateResponse,
  opsCommunityLifecycleOptionsBody,
  opsCommunitySuspendBody,
  opsCommunitySuspendResponse,
  opsCommunityUnsuspendBody,
  opsCommunityUnsuspendResponse,
  opsCommunityTypeCreateBody,
  opsCommunityTypesListBody,
  opsCommunityTypesListResponse,
  opsCommunityUpdateBody,
  opsDirectoryResponse,
  opsEnrolmentStartBody,
  opsEnrolmentStatusResponse,
  opsEnrolmentVerifyBody,
  opsExpiresInResponse,
  opsMeResponse,
  opsOrganisationBillingReconcileBody,
  opsOrganisationBillingReconcileResponse,
  opsOrganisationDetailResponse,
  opsOrganisationGetBody,
  opsOrganisationUpdateBody,
  opsPasskeyAuthenticateOptionsBody,
  opsPasskeyAuthenticateOptionsResponse,
  opsPasskeyAuthenticateVerifyBody,
  opsPasskeyRegisterOptionsBody,
  opsPasskeyRegisterOptionsResponse,
  opsPasskeyRegisterVerifyBody,
  opsRolesResponse,
  opsSecondFactorResetBody,
  opsSecondFactorResetOptionsBody,
  opsSecondFactorResetResponse,
  opsSecondFactorSetupCodeBody,
  opsSecondFactorSetupCodeOptionsBody,
  opsSecondFactorSetupCodeResponse,
  opsSessionEndBody,
  opsSessionRefreshBody,
  passkeyAuthenticateOptionsBody,
  passkeyAuthenticateOptionsResponse,
  passkeyAuthenticateVerifyBody,
  passkeyRegisterOptionsBody,
  passkeyRegisterOptionsResponse,
  passkeyRegisterVerifyBody,
  rolesResponse,
  sessionEndBody,
  sessionRefreshBody,
  SUSPENSION_REASON_KEYS,
} from "./ops.js";

describe("ops request schemas", () => {
  it("enrolment start accepts a valid body and rejects extra, missing, and wrong type", () => {
    expect(enrolmentStartBody.safeParse({ email: "ada@example.test" }).success).toBe(true);
    expect(opsEnrolmentStartBody.safeParse({ email: "ada@example.test" }).success).toBe(true);

    expect(enrolmentStartBody.safeParse({ email: "ada@example.test", extra: 1 }).success).toBe(
      false,
    );
    expect(enrolmentStartBody.safeParse({}).success).toBe(false);
    expect(enrolmentStartBody.safeParse({ email: 123 }).success).toBe(false);
    expect(enrolmentStartBody.safeParse({ email: "" }).success).toBe(false);
  });

  it("enrolment verify accepts a valid body and rejects extra, missing, and wrong type", () => {
    const valid = {
      email: "ada@example.test",
      emailCode: "01234567",
      enrolmentCode: "code-abc-123",
    };
    expect(enrolmentVerifyBody.safeParse(valid).success).toBe(true);
    expect(opsEnrolmentVerifyBody.safeParse(valid).success).toBe(true);

    expect(enrolmentVerifyBody.safeParse({ ...valid, extra: "extra" }).success).toBe(false);
    expect(
      enrolmentVerifyBody.safeParse({ email: "ada@example.test", emailCode: "01234567" }).success,
    ).toBe(false);
    expect(
      enrolmentVerifyBody.safeParse({
        email: "ada@example.test",
        emailCode: 12345678,
        enrolmentCode: "code-abc-123",
      }).success,
    ).toBe(false);
    expect(
      enrolmentVerifyBody.safeParse({
        email: "",
        emailCode: "01234567",
        enrolmentCode: "code-abc-123",
      }).success,
    ).toBe(false);
  });

  it("passkey register options accepts a valid body and rejects extra keys and wrong type", () => {
    expect(passkeyRegisterOptionsBody.safeParse({}).success).toBe(true);
    expect(opsPasskeyRegisterOptionsBody.safeParse({}).success).toBe(true);

    expect(passkeyRegisterOptionsBody.safeParse({ extra: 1 }).success).toBe(false);
    expect(passkeyRegisterOptionsBody.safeParse("not an object").success).toBe(false);
  });

  it("passkey register verify accepts a valid body and rejects extra, missing, and wrong type", () => {
    const valid = {
      clientDataJSON: "base64url-clientData",
      attestationObject: "base64url-attestation",
    };
    expect(passkeyRegisterVerifyBody.safeParse(valid).success).toBe(true);
    expect(opsPasskeyRegisterVerifyBody.safeParse(valid).success).toBe(true);

    expect(passkeyRegisterVerifyBody.safeParse({ ...valid, extra: 1 }).success).toBe(false);
    expect(
      passkeyRegisterVerifyBody.safeParse({ clientDataJSON: "base64url-clientData" }).success,
    ).toBe(false);
    expect(
      passkeyRegisterVerifyBody.safeParse({
        clientDataJSON: 123,
        attestationObject: "base64url-attestation",
      }).success,
    ).toBe(false);
    expect(
      passkeyRegisterVerifyBody.safeParse({
        clientDataJSON: "",
        attestationObject: "base64url-attestation",
      }).success,
    ).toBe(false);
  });

  it("passkey authenticate options accepts a valid body and rejects extra keys and wrong type", () => {
    expect(passkeyAuthenticateOptionsBody.safeParse({}).success).toBe(true);
    expect(opsPasskeyAuthenticateOptionsBody.safeParse({}).success).toBe(true);

    expect(passkeyAuthenticateOptionsBody.safeParse({ extra: 1 }).success).toBe(false);
    expect(passkeyAuthenticateOptionsBody.safeParse(123).success).toBe(false);
  });

  it("passkey authenticate verify accepts a valid body and rejects extra, missing, and wrong type", () => {
    const valid = {
      credentialId: "base64url-credId",
      clientDataJSON: "base64url-clientData",
      authenticatorData: "base64url-authData",
      signature: "base64url-sig",
    };
    expect(passkeyAuthenticateVerifyBody.safeParse(valid).success).toBe(true);
    expect(opsPasskeyAuthenticateVerifyBody.safeParse(valid).success).toBe(true);

    expect(passkeyAuthenticateVerifyBody.safeParse({ ...valid, extra: 1 }).success).toBe(false);
    expect(
      passkeyAuthenticateVerifyBody.safeParse({
        credentialId: "base64url-credId",
        clientDataJSON: "base64url-clientData",
        authenticatorData: "base64url-authData",
      }).success,
    ).toBe(false);
    expect(
      passkeyAuthenticateVerifyBody.safeParse({
        ...valid,
        signature: 12345,
      }).success,
    ).toBe(false);
    expect(
      passkeyAuthenticateVerifyBody.safeParse({
        ...valid,
        credentialId: "",
      }).success,
    ).toBe(false);
  });

  it("session refresh accepts a valid body and rejects extra keys and wrong type", () => {
    expect(sessionRefreshBody.safeParse({}).success).toBe(true);
    expect(opsSessionRefreshBody.safeParse({}).success).toBe(true);

    expect(sessionRefreshBody.safeParse({ extra: 1 }).success).toBe(false);
    expect(sessionRefreshBody.safeParse(null).success).toBe(false);
  });

  it("session end accepts a valid body and rejects extra keys and wrong type", () => {
    expect(sessionEndBody.safeParse({}).success).toBe(true);
    expect(opsSessionEndBody.safeParse({}).success).toBe(true);

    expect(sessionEndBody.safeParse({ extra: 1 }).success).toBe(false);
    expect(sessionEndBody.safeParse(false).success).toBe(false);
  });
});

describe("ops response schemas", () => {
  it("expiresIn accepts non-negative integers and rejects negatives, floats, extra keys, and wrong types", () => {
    expect(expiresInResponse.safeParse({ expiresIn: 900 }).success).toBe(true);
    expect(expiresInResponse.safeParse({ expiresIn: 0 }).success).toBe(true);
    expect(opsExpiresInResponse.safeParse({ expiresIn: 900 }).success).toBe(true);

    expect(expiresInResponse.safeParse({ expiresIn: -1 }).success).toBe(false);
    expect(expiresInResponse.safeParse({ expiresIn: 12.34 }).success).toBe(false);
    expect(expiresInResponse.safeParse({ expiresIn: 900, extra: 1 }).success).toBe(false);
    expect(expiresInResponse.safeParse({}).success).toBe(false);
    expect(expiresInResponse.safeParse({ expiresIn: "900" }).success).toBe(false);
  });

  it("enrolment status accepts enrolment and activated and rejects other values, extra keys, and wrong types", () => {
    expect(enrolmentStatusResponse.safeParse({ status: "enrolment" }).success).toBe(true);
    expect(enrolmentStatusResponse.safeParse({ status: "activated" }).success).toBe(true);
    expect(opsEnrolmentStatusResponse.safeParse({ status: "enrolment" }).success).toBe(true);

    expect(enrolmentStatusResponse.safeParse({ status: "pending" }).success).toBe(false);
    expect(enrolmentStatusResponse.safeParse({ status: "enrolment", extra: 1 }).success).toBe(
      false,
    );
    expect(enrolmentStatusResponse.safeParse({}).success).toBe(false);
    expect(enrolmentStatusResponse.safeParse({ status: 123 }).success).toBe(false);
  });

  it("activated accepts booleans and rejects extra keys, missing keys, and wrong types", () => {
    expect(activatedResponse.safeParse({ activated: true }).success).toBe(true);
    expect(activatedResponse.safeParse({ activated: false }).success).toBe(true);
    expect(opsActivatedResponse.safeParse({ activated: true }).success).toBe(true);

    expect(activatedResponse.safeParse({ activated: true, extra: 1 }).success).toBe(false);
    expect(activatedResponse.safeParse({}).success).toBe(false);
    expect(activatedResponse.safeParse({ activated: "true" }).success).toBe(false);
  });

  it("roles accepts array of strings and rejects extra keys, missing keys, and wrong element types", () => {
    expect(rolesResponse.safeParse({ roles: ["platform_admin", "platform_support"] }).success).toBe(
      true,
    );
    expect(rolesResponse.safeParse({ roles: [] }).success).toBe(true);
    expect(opsRolesResponse.safeParse({ roles: ["platform_admin"] }).success).toBe(true);
    expect(
      opsMeResponse.safeParse({ roles: ["platform_admin"], supportRequests: false }).success,
    ).toBe(true);
    expect(
      opsMeResponse.safeParse({ roles: ["platform_admin"], supportRequests: true }).success,
    ).toBe(true);
    // The switch value is required and must be a boolean; nothing else rides along.
    expect(opsMeResponse.safeParse({ roles: ["platform_admin"] }).success).toBe(false);
    expect(
      opsMeResponse.safeParse({ roles: ["platform_admin"], supportRequests: "true" }).success,
    ).toBe(false);
    expect(opsMeResponse.safeParse({ roles: [], supportRequests: true, extra: 1 }).success).toBe(
      false,
    );

    expect(rolesResponse.safeParse({ roles: [], extra: 1 }).success).toBe(false);
    expect(rolesResponse.safeParse({}).success).toBe(false);
    expect(rolesResponse.safeParse({ roles: [123] }).success).toBe(false);
    expect(rolesResponse.safeParse({ roles: "admin" }).success).toBe(false);
  });

  it("directory accepts valid organisations and communities and enforces strictness", () => {
    const valid = {
      organisations: [
        {
          id: "org-1",
          slug: "acme",
          kind: "charity",
          region: "ap-southeast-2",
          name: "Acme",
          createdAt: "2026-12-03T01:00:00.000Z",
          communities: [
            {
              id: "comm-1",
              slug: "parish-a",
              name: "Parish A",
              typeKey: "church",
              typeLabel: "Parish / church",
              suspended: false,
            },
            {
              id: "comm-2",
              slug: "parish-b",
              name: null,
              typeKey: "church",
              typeLabel: "Parish / church",
              suspended: true,
            },
          ],
        },
      ],
      truncated: false,
    };
    expect(directoryResponse.safeParse(valid).success).toBe(true);
    expect(opsDirectoryResponse.safeParse(valid).success).toBe(true);
    expect(directoryResponse.safeParse({ organisations: [], truncated: true }).success).toBe(true);

    // The billing summary is optional (absent for a role without billing view), null for no account,
    // and strict: an unknown key or an unknown state is refused.
    const withBilling = (billing: unknown) => ({
      ...valid,
      organisations: [{ ...valid.organisations[0], billing }],
    });
    expect(
      directoryResponse.safeParse(
        withBilling({ state: "read_only", planLookupKey: "starter_monthly", quantity: 3 }),
      ).success,
    ).toBe(true);
    expect(directoryResponse.safeParse(withBilling(null)).success).toBe(true);
    expect(
      directoryResponse.safeParse(
        withBilling({ state: "read_only", planLookupKey: null, quantity: null, extra: 1 }),
      ).success,
    ).toBe(false);
    expect(
      directoryResponse.safeParse(
        withBilling({ state: "weird", planLookupKey: null, quantity: null }),
      ).success,
    ).toBe(false);
    // Root extra key
    expect(directoryResponse.safeParse({ ...valid, extra: 1 }).success).toBe(false);
    // Missing truncated
    expect(directoryResponse.safeParse({ organisations: valid.organisations }).success).toBe(false);
    // Missing organisations
    expect(directoryResponse.safeParse({ truncated: false }).success).toBe(false);
    // Extra key in organisation
    expect(
      directoryResponse.safeParse({
        organisations: [
          {
            ...valid.organisations[0],
            extra: 1,
          },
        ],
        truncated: false,
      }).success,
    ).toBe(false);
    // Missing key in organisation (e.g. region)
    expect(
      directoryResponse.safeParse({
        organisations: [
          {
            id: "org-1",
            slug: "acme",
            name: null,
            kind: "charity",
            communities: [],
          },
        ],
        truncated: false,
      }).success,
    ).toBe(false);
    // Extra key in community
    expect(
      directoryResponse.safeParse({
        organisations: [
          {
            id: "org-1",
            slug: "acme",
            name: null,
            kind: "charity",
            region: "ap-southeast-2",
            communities: [
              {
                id: "comm-1",
                slug: "parish-a",
                name: null,
                typeKey: "church",
                typeLabel: "Church",
                suspended: false,
                extra: 1,
              },
            ],
          },
        ],
        truncated: false,
      }).success,
    ).toBe(false);
    // Missing key in community
    expect(
      directoryResponse.safeParse({
        organisations: [
          {
            id: "org-1",
            slug: "acme",
            name: null,
            kind: "charity",
            region: "ap-southeast-2",
            communities: [{ id: "comm-1" }],
          },
        ],
        truncated: false,
      }).success,
    ).toBe(false);
    // A community without `suspended`
    expect(
      directoryResponse.safeParse({
        organisations: [
          {
            id: "org-1",
            slug: "acme",
            name: null,
            kind: "charity",
            region: "ap-southeast-2",
            communities: [
              { id: "comm-1", slug: "a", name: null, typeKey: "church", typeLabel: "Church" },
            ],
          },
        ],
        truncated: false,
      }).success,
    ).toBe(false);
    // Wrong types
    expect(directoryResponse.safeParse({ organisations: "none", truncated: false }).success).toBe(
      false,
    );
    expect(directoryResponse.safeParse({ organisations: [], truncated: "false" }).success).toBe(
      false,
    );
  });

  it("passkey register options accepts a full valid body, accepts excludeCredentials as empty, and rejects invalid structures", () => {
    const valid = {
      challenge: "AQID",
      rp: {
        id: "ops.example.test",
        name: "Community Hub operations",
      },
      user: {
        id: "AQID",
        name: "Community Hub operator",
        displayName: "Community Hub operator",
      },
      pubKeyCredParams: [{ type: "public-key" as const, alg: -7 }],
      attestation: "none" as const,
      authenticatorSelection: {
        userVerification: "preferred" as const,
        residentKey: "required" as const,
      },
      excludeCredentials: [{ type: "public-key" as const, id: "AQID" }],
    };

    expect(passkeyRegisterOptionsResponse.safeParse(valid).success).toBe(true);
    expect(opsPasskeyRegisterOptionsResponse.safeParse(valid).success).toBe(true);
    expect(
      passkeyRegisterOptionsResponse.safeParse({ ...valid, excludeCredentials: [] }).success,
    ).toBe(true);

    // missing rp.name
    expect(
      passkeyRegisterOptionsResponse.safeParse({
        ...valid,
        rp: { id: valid.rp.id },
      }).success,
    ).toBe(false);

    // missing excludeCredentials
    const withoutExcludeCredentials: Record<string, unknown> = { ...valid };
    delete withoutExcludeCredentials.excludeCredentials;
    expect(passkeyRegisterOptionsResponse.safeParse(withoutExcludeCredentials).success).toBe(false);

    // an extra top-level key
    expect(
      passkeyRegisterOptionsResponse.safeParse({
        ...valid,
        extra: 1,
      }).success,
    ).toBe(false);

    // an extra key inside rp
    expect(
      passkeyRegisterOptionsResponse.safeParse({
        ...valid,
        rp: { ...valid.rp, extra: 1 },
      }).success,
    ).toBe(false);

    // attestation: "direct"
    expect(
      passkeyRegisterOptionsResponse.safeParse({
        ...valid,
        attestation: "direct",
      }).success,
    ).toBe(false);

    // residentKey: "preferred"
    expect(
      passkeyRegisterOptionsResponse.safeParse({
        ...valid,
        authenticatorSelection: {
          ...valid.authenticatorSelection,
          residentKey: "preferred",
        },
      }).success,
    ).toBe(false);
  });

  it("passkey authenticate options passes with and without userVerification, and rejects preferred or extra keys", () => {
    const valid = {
      challenge: "AQID",
      rpId: "ops.example.test",
    };

    expect(passkeyAuthenticateOptionsResponse.safeParse(valid).success).toBe(true);
    expect(opsPasskeyAuthenticateOptionsResponse.safeParse(valid).success).toBe(true);
    expect(
      passkeyAuthenticateOptionsResponse.safeParse({
        ...valid,
        userVerification: "required",
      }).success,
    ).toBe(true);
    expect(
      opsPasskeyAuthenticateOptionsResponse.safeParse({
        ...valid,
        userVerification: "required",
      }).success,
    ).toBe(true);

    expect(
      passkeyAuthenticateOptionsResponse.safeParse({
        ...valid,
        userVerification: "preferred",
      }).success,
    ).toBe(false);
    expect(
      passkeyAuthenticateOptionsResponse.safeParse({
        ...valid,
        extra: 1,
      }).success,
    ).toBe(false);
  });
});

describe("ops support reset schemas", () => {
  const assertion = {
    credentialId: "base64url-credId",
    clientDataJSON: "base64url-clientData",
    authenticatorData: "base64url-authData",
    signature: "base64url-sig",
  };
  const valid = { email: "ada@example.test", ticketReference: "SUP-1234", assertion };

  it("the options body is empty and strict", () => {
    expect(opsSecondFactorResetOptionsBody.safeParse({}).success).toBe(true);
    expect(opsSecondFactorResetOptionsBody.safeParse({ extra: 1 }).success).toBe(false);
  });

  it("the reset body accepts a valid body and rejects extra, missing and malformed fields", () => {
    expect(opsSecondFactorResetBody.safeParse(valid).success).toBe(true);
    expect(opsSecondFactorResetBody.safeParse({ ...valid, extra: 1 }).success).toBe(false);
    expect(opsSecondFactorResetBody.safeParse({ ...valid, assertion: undefined }).success).toBe(
      false,
    );
    expect(
      opsSecondFactorResetBody.safeParse({ ...valid, assertion: { ...assertion, extra: 1 } })
        .success,
    ).toBe(false);
    expect(opsSecondFactorResetBody.safeParse({ ...valid, email: "" }).success).toBe(false);
    expect(opsSecondFactorResetBody.safeParse({ ...valid, email: 5 }).success).toBe(false);
  });

  it("the address is a string of 1 to 254 characters (the route checks its format)", () => {
    expect(opsSecondFactorResetBody.safeParse({ ...valid, email: "x" }).success).toBe(true);
    expect(opsSecondFactorResetBody.safeParse({ ...valid, email: "x".repeat(254) }).success).toBe(
      true,
    );
    expect(opsSecondFactorResetBody.safeParse({ ...valid, email: "x".repeat(255) }).success).toBe(
      false,
    );
  });

  it("the ticket reference is 3 to 32 ASCII letters, digits and dashes", () => {
    for (const ticketReference of ["abc", "SUP-1234", "a-b-c", "A".repeat(32)]) {
      expect(opsSecondFactorResetBody.safeParse({ ...valid, ticketReference }).success).toBe(true);
    }
    for (const ticketReference of [
      "ab",
      "A".repeat(33),
      "has space",
      "under_score",
      "dot.dot",
      "tab\t",
      "line\n",
      "café-1",
      "",
    ]) {
      expect(opsSecondFactorResetBody.safeParse({ ...valid, ticketReference }).success).toBe(false);
    }
  });

  it("the reset body no longer takes markForSetupCode: every reset marks", () => {
    for (const markForSetupCode of [true, false, "true", null]) {
      expect(opsSecondFactorResetBody.safeParse({ ...valid, markForSetupCode }).success).toBe(
        false,
      );
    }
  });

  it("the reset answer is the set-up code alone", () => {
    expect(opsSecondFactorResetResponse.safeParse({ code: "x" }).success).toBe(true);
    for (const answer of [{}, { code: "" }, { code: "x", extra: 1 }]) {
      expect(opsSecondFactorResetResponse.safeParse(answer).success).toBe(false);
    }
  });
});

describe("ops support set-up code schemas", () => {
  const assertion = {
    credentialId: "base64url-credId",
    clientDataJSON: "base64url-clientData",
    authenticatorData: "base64url-authData",
    signature: "base64url-sig",
  };
  const valid = { email: "ada@example.test", ticketReference: "SUP-1234", assertion };

  it("the options body is empty and strict", () => {
    expect(opsSecondFactorSetupCodeOptionsBody.safeParse({}).success).toBe(true);
    expect(opsSecondFactorSetupCodeOptionsBody.safeParse({ extra: 1 }).success).toBe(false);
    expect(opsSecondFactorSetupCodeOptionsBody.safeParse(null).success).toBe(false);
  });

  it("the issue body accepts email, ticketReference and assertion and rejects extra, missing and malformed fields", () => {
    expect(opsSecondFactorSetupCodeBody.safeParse(valid).success).toBe(true);
    expect(opsSecondFactorSetupCodeBody.safeParse({ ...valid, extra: 1 }).success).toBe(false);
    expect(
      opsSecondFactorSetupCodeBody.safeParse({ ...valid, markForSetupCode: true }).success,
    ).toBe(false);
    expect(opsSecondFactorSetupCodeBody.safeParse({ ...valid, assertion: undefined }).success).toBe(
      false,
    );
    expect(
      opsSecondFactorSetupCodeBody.safeParse({ ...valid, assertion: { ...assertion, extra: 1 } })
        .success,
    ).toBe(false);
    expect(opsSecondFactorSetupCodeBody.safeParse({ ...valid, email: "" }).success).toBe(false);
    expect(
      opsSecondFactorSetupCodeBody.safeParse({ ...valid, email: "x".repeat(255) }).success,
    ).toBe(false);
    for (const ticketReference of [
      "ab",
      "A".repeat(33),
      "has space",
      "under_score",
      "line\n",
      "",
    ]) {
      expect(opsSecondFactorSetupCodeBody.safeParse({ ...valid, ticketReference }).success).toBe(
        false,
      );
    }
  });

  it("the issue response holds a non-empty code and is strict", () => {
    expect(
      opsSecondFactorSetupCodeResponse.safeParse({ code: "ABCD-EFGH-IJKL-MNOP" }).success,
    ).toBe(true);
    expect(opsSecondFactorSetupCodeResponse.safeParse({ code: "" }).success).toBe(false);
    expect(opsSecondFactorSetupCodeResponse.safeParse({}).success).toBe(false);
    expect(opsSecondFactorSetupCodeResponse.safeParse({ code: 123 }).success).toBe(false);
    expect(
      opsSecondFactorSetupCodeResponse.safeParse({
        code: "ABCD-EFGH-IJKL-MNOP",
        extra: 1,
      }).success,
    ).toBe(false);
  });

  describe("the community routes", () => {
    const ORG = "11111111-1111-4111-8111-111111111111";
    const COMMUNITY = "22222222-2222-4222-8222-222222222222";
    const assertion = {
      credentialId: "AQ",
      clientDataJSON: "AQ",
      authenticatorData: "AQ",
      signature: "AQ",
    };
    const newOrganisation = {
      organisation: {
        new: { name: "Diocese of Example", slug: "example-diocese", several: false },
      },
      community: { name: "St Mary", slug: "st-mary", typeKey: "church" },
      ownerEmail: "owner@example.test",
      billingMode: "self_serve",
      ticketReference: "SUP-1234",
      assertion,
    };

    it("the empty-body options schema refuses any key", () => {
      expect(opsCommunityCreateOptionsBody.safeParse({}).success).toBe(true);
      expect(opsCommunityCreateOptionsBody.safeParse({ extra: 1 }).success).toBe(false);
      expect(opsCommunityTypesListBody.safeParse({}).success).toBe(true);
      expect(opsCommunityTypesListBody.safeParse({ extra: 1 }).success).toBe(false);
    });

    it("create needs an owner address for a new organisation and refuses one for an existing one", () => {
      expect(opsCommunityCreateBody.safeParse(newOrganisation).success).toBe(true);
      const noOwner: Record<string, unknown> = { ...newOrganisation };
      delete noOwner.ownerEmail;
      expect(opsCommunityCreateBody.safeParse(noOwner).success).toBe(false);

      const existing: Record<string, unknown> = {
        ...noOwner,
        organisation: { existingId: ORG },
      };
      delete existing.billingMode;
      expect(opsCommunityCreateBody.safeParse(existing).success).toBe(true);
      expect(
        opsCommunityCreateBody.safeParse({ ...existing, ownerEmail: "owner@example.test" }).success,
      ).toBe(false);
    });

    it("create asks how a new organisation pays, and refuses it for an existing one", () => {
      expect(
        opsCommunityCreateBody.safeParse({ ...newOrganisation, billingMode: "invoiced" }).success,
      ).toBe(true);
      expect(
        opsCommunityCreateBody.safeParse({ ...newOrganisation, billingMode: "card" }).success,
      ).toBe(false);
      const unasked: Record<string, unknown> = { ...newOrganisation };
      delete unasked.billingMode;
      expect(opsCommunityCreateBody.safeParse(unasked).success).toBe(false);
      const existing: Record<string, unknown> = {
        ...newOrganisation,
        organisation: { existingId: ORG },
      };
      delete existing.ownerEmail;
      const refused = opsCommunityCreateBody.safeParse(existing);
      expect(refused.success).toBe(false);
      expect(refused.error?.issues.map((issue) => issue.path.join("."))).toEqual(["billingMode"]);
    });

    it("create is strict at every level and needs a ticket and an assertion", () => {
      expect(opsCommunityCreateBody.safeParse({ ...newOrganisation, extra: 1 }).success).toBe(
        false,
      );
      expect(
        opsCommunityCreateBody.safeParse({
          ...newOrganisation,
          organisation: { new: { ...newOrganisation.organisation.new, extra: 1 } },
        }).success,
      ).toBe(false);
      expect(
        opsCommunityCreateBody.safeParse({
          ...newOrganisation,
          community: { ...newOrganisation.community, extra: 1 },
        }).success,
      ).toBe(false);
      expect(
        opsCommunityCreateBody.safeParse({ ...newOrganisation, ticketReference: "no" }).success,
      ).toBe(false);
      const noAssertion: Record<string, unknown> = { ...newOrganisation };
      delete noAssertion.assertion;
      expect(opsCommunityCreateBody.safeParse(noAssertion).success).toBe(false);
      // Both a new and an existing organisation at once is not allowed.
      expect(
        opsCommunityCreateBody.safeParse({
          ...newOrganisation,
          organisation: { ...newOrganisation.organisation, existingId: ORG },
        }).success,
      ).toBe(false);
      expect(
        opsCommunityCreateBody.safeParse({ ...newOrganisation, organisation: { existingId: "x" } })
          .success,
      ).toBe(false);
    });

    it("the create answer holds ids, the owner state and how a new client pays", () => {
      const answer = { organisationId: ORG, communityId: COMMUNITY, owner: "marked" };
      expect(opsCommunityCreateResponse.safeParse(answer).success).toBe(true);
      expect(opsCommunityCreateResponse.safeParse({ ...answer, owner: "none" }).success).toBe(true);
      for (const billingMode of ["self_serve", "invoiced"]) {
        expect(opsCommunityCreateResponse.safeParse({ ...answer, billingMode }).success).toBe(true);
      }
      expect(opsCommunityCreateResponse.safeParse({ ...answer, billingMode: "card" }).success).toBe(
        false,
      );
      // The one thing a create says about billing is that it could not be updated.
      expect(opsCommunityCreateResponse.safeParse({ ...answer, billing: "failed" }).success).toBe(
        true,
      );
      expect(opsCommunityCreateResponse.safeParse({ ...answer, billing: "updated" }).success).toBe(
        false,
      );
      expect(opsCommunityCreateResponse.safeParse({ ...answer, owner: "other" }).success).toBe(
        false,
      );
      expect(
        opsCommunityCreateResponse.safeParse({ ...answer, ownerEmail: "owner@example.test" })
          .success,
      ).toBe(false);
    });

    it("update bodies are strict and an update names something to change", () => {
      expect(
        opsOrganisationUpdateBody.safeParse({ organisationId: ORG, name: "New" }).success,
      ).toBe(true);
      expect(
        opsOrganisationUpdateBody.safeParse({ organisationId: ORG, name: "New", extra: 1 }).success,
      ).toBe(false);
      expect(
        opsOrganisationUpdateBody.safeParse({ organisationId: "x", name: "New" }).success,
      ).toBe(false);
      expect(opsCommunityUpdateBody.safeParse({ communityId: COMMUNITY, name: "N" }).success).toBe(
        true,
      );
      expect(
        opsCommunityUpdateBody.safeParse({
          communityId: COMMUNITY,
          typeKey: "church",
          verticalPack: "faith-church",
        }).success,
      ).toBe(true);
      expect(opsCommunityUpdateBody.safeParse({ communityId: COMMUNITY }).success).toBe(false);
      expect(
        opsCommunityUpdateBody.safeParse({ communityId: COMMUNITY, name: "N", extra: 1 }).success,
      ).toBe(false);
    });

    it("the type bodies and answers are strict", () => {
      const body = { key: "church", label: "Parish / church", defaultVerticalPack: "faith-church" };
      expect(opsCommunityTypeCreateBody.safeParse(body).success).toBe(true);
      expect(opsCommunityTypeCreateBody.safeParse({ ...body, extra: 1 }).success).toBe(false);
      expect(opsCommunityTypeCreateBody.safeParse({ key: "church" }).success).toBe(false);
      const row = { ...body, communityCount: 2 };
      expect(opsCommunityTypesListResponse.safeParse([row]).success).toBe(true);
      expect(opsCommunityTypesListResponse.safeParse([{ ...row, extra: 1 }]).success).toBe(false);
      expect(opsCommunityTypesListResponse.safeParse({ types: [row] }).success).toBe(false);
    });

    it("the organisation get body and detail answer are strict", () => {
      expect(opsOrganisationGetBody.safeParse({ organisationId: ORG }).success).toBe(true);
      expect(opsOrganisationGetBody.safeParse({ organisationId: "x" }).success).toBe(false);
      expect(opsOrganisationGetBody.safeParse({ organisationId: ORG, extra: 1 }).success).toBe(
        false,
      );
      const detail = {
        id: ORG,
        slug: "example-diocese",
        name: null,
        kind: "implicit",
        region: "au",
        createdAt: null,
        communities: [
          {
            id: COMMUNITY,
            slug: "st-mary",
            name: "St Mary",
            typeKey: "church",
            typeLabel: "Parish / church",
            verticalPack: "faith-church",
            suspendedAt: null,
            suspendedReason: null,
          },
        ],
        billingCollection: null,
      };
      expect(opsOrganisationDetailResponse.safeParse(detail).success).toBe(true);
      expect(opsOrganisationDetailResponse.safeParse({ ...detail, owner: "x" }).success).toBe(
        false,
      );
      const [community] = detail.communities;
      const withCommunity = (patch: Record<string, unknown>) => ({
        ...detail,
        communities: [{ ...community, ...patch }],
      });
      // Per community: whether it is suspended and why.
      expect(
        opsOrganisationDetailResponse.safeParse(
          withCommunity({ suspendedAt: "2026-12-08T12:00:00.000Z", suspendedReason: "abuse" }),
        ).success,
      ).toBe(true);
      expect(
        opsOrganisationDetailResponse.safeParse(
          withCommunity({ suspendedAt: "2026-12-08T12:00:00.000Z" }),
        ).success,
      ).toBe(false);
      expect(
        opsOrganisationDetailResponse.safeParse(withCommunity({ suspendedReason: "because" }))
          .success,
      ).toBe(false);
      expect(
        opsOrganisationDetailResponse.safeParse({
          ...detail,
          communities: [
            {
              id: COMMUNITY,
              slug: "a",
              name: null,
              typeKey: "c",
              typeLabel: "C",
              verticalPack: "p",
            },
          ],
        }).success,
      ).toBe(false);
      // Expected and actual collection state, null when there is no live subscription.
      for (const actual of ["paused", "active", "unknown"]) {
        expect(
          opsOrganisationDetailResponse.safeParse({
            ...detail,
            billingCollection: { expected: "paused", actual },
          }).success,
        ).toBe(true);
      }
      expect(
        opsOrganisationDetailResponse.safeParse({
          ...detail,
          billingCollection: { expected: "unknown", actual: "paused" },
        }).success,
      ).toBe(false);
      expect(
        opsOrganisationDetailResponse.safeParse({
          ...detail,
          billingCollection: { expected: "paused", actual: "paused", extra: 1 },
        }).success,
      ).toBe(false);
      const collection = { expected: "active", actual: "active" };
      const withMismatch = (quantityMismatch: unknown) =>
        opsOrganisationDetailResponse.safeParse({
          ...detail,
          billingCollection: { ...collection, quantityMismatch },
        }).success;
      expect(withMismatch({ communities: 2, billed: 1 })).toBe(true);
      expect(withMismatch({ communities: 2 })).toBe(false);
      expect(withMismatch({ communities: 2, billed: 1, amount: 5 })).toBe(false);
      const withoutCollection: Record<string, unknown> = { ...detail };
      delete withoutCollection.billingCollection;
      expect(opsOrganisationDetailResponse.safeParse(withoutCollection).success).toBe(false);
    });

    it("the billing reconcile body takes an organisation, a ticket and a passkey, and the answer is strict", () => {
      const body = { organisationId: ORG, ticketReference: "SUP-1234", assertion };
      expect(opsOrganisationBillingReconcileBody.safeParse(body).success).toBe(true);
      expect(opsOrganisationBillingReconcileBody.safeParse({ ...body, extra: 1 }).success).toBe(
        false,
      );
      expect(
        opsOrganisationBillingReconcileBody.safeParse({ ...body, organisationId: "x" }).success,
      ).toBe(false);
      for (const missing of ["organisationId", "ticketReference", "assertion"]) {
        const without: Record<string, unknown> = { ...body };
        delete without[missing];
        expect(opsOrganisationBillingReconcileBody.safeParse(without).success, missing).toBe(false);
      }
      for (const billing of ["paused", "resumed", "updated", "unchanged", "failed"]) {
        expect(opsOrganisationBillingReconcileResponse.safeParse({ billing }).success).toBe(true);
      }
      expect(opsOrganisationBillingReconcileResponse.safeParse({ billing: "maybe" }).success).toBe(
        false,
      );
      expect(
        opsOrganisationBillingReconcileResponse.safeParse({ billing: "paused", extra: 1 }).success,
      ).toBe(false);
    });

    it("suspend and unsuspend bodies are strict, take a ticket and a passkey, and name no organisation", () => {
      const suspend = {
        communityId: COMMUNITY,
        reason: "non_payment",
        ticketReference: "SUP-1234",
        assertion,
      };
      expect(opsCommunitySuspendBody.safeParse(suspend).success).toBe(true);
      expect(opsCommunitySuspendBody.safeParse({ ...suspend, extra: 1 }).success).toBe(false);
      expect(opsCommunitySuspendBody.safeParse({ ...suspend, reason: "because" }).success).toBe(
        false,
      );
      expect(opsCommunitySuspendBody.safeParse({ ...suspend, communityId: "x" }).success).toBe(
        false,
      );
      for (const missing of ["communityId", "reason", "ticketReference", "assertion"]) {
        const without: Record<string, unknown> = { ...suspend };
        delete without[missing];
        expect(opsCommunitySuspendBody.safeParse(without).success, missing).toBe(false);
      }
      expect(opsCommunitySuspendBody.safeParse({ ...suspend, ticketReference: "no" }).success).toBe(
        false,
      );
      for (const reason of SUSPENSION_REASON_KEYS) {
        expect(opsCommunitySuspendBody.safeParse({ ...suspend, reason }).success).toBe(true);
      }

      const unsuspend = { communityId: COMMUNITY, ticketReference: "SUP-1234", assertion };
      expect(opsCommunityUnsuspendBody.safeParse(unsuspend).success).toBe(true);
      expect(opsCommunityUnsuspendBody.safeParse({ ...unsuspend, reason: "other" }).success).toBe(
        false,
      );
      const noTicket: Record<string, unknown> = { ...unsuspend };
      delete noTicket.ticketReference;
      expect(opsCommunityUnsuspendBody.safeParse(noTicket).success).toBe(false);
      expect(opsCommunityLifecycleOptionsBody.safeParse({}).success).toBe(true);
      expect(opsCommunityLifecycleOptionsBody.safeParse({ extra: 1 }).success).toBe(false);
    });

    it("the suspend and unsuspend answers are strict", () => {
      expect(opsCommunitySuspendResponse.safeParse({ billing: "paused" }).success).toBe(true);
      expect(
        opsCommunitySuspendResponse.safeParse({ billing: "failed", audit: "failed" }).success,
      ).toBe(true);
      expect(opsCommunitySuspendResponse.safeParse({ billing: "resumed" }).success).toBe(false);
      expect(
        opsCommunitySuspendResponse.safeParse({ billing: "paused", audit: "ok" }).success,
      ).toBe(false);
      expect(opsCommunityUnsuspendResponse.safeParse({ billing: "resumed" }).success).toBe(true);
      expect(opsCommunityUnsuspendResponse.safeParse({ billing: "paused" }).success).toBe(false);
      expect(
        opsCommunityUnsuspendResponse.safeParse({ billing: "unchanged", extra: 1 }).success,
      ).toBe(false);
    });
  });
});

const UID = "11111111-1111-4111-8111-111111111111";
const UID2 = "22222222-2222-4222-8222-222222222222";
const assertion = {
  credentialId: "c",
  clientDataJSON: "d",
  authenticatorData: "a",
  signature: "s",
};
const grantBody = {
  email: "someone@example.test",
  roleKeys: ["platform_support"],
  ticketReference: "TICKET-123",
  assertion,
};

describe("ops operator schemas", () => {
  it("accepts a well-formed grant, revoke and recover and refuses extra keys", () => {
    expect(opsOperatorGrantBody.safeParse(grantBody).success).toBe(true);
    expect(opsOperatorGrantBody.safeParse({ ...grantBody, extra: 1 }).success).toBe(false);
    const revoke = { userId: UID, ticketReference: "TICKET-123", assertion };
    expect(opsOperatorRevokeBody.safeParse(revoke).success).toBe(true);
    expect(opsOperatorRevokeBody.safeParse({ ...revoke, email: "a@b.test" }).success).toBe(false);
    const recover = { ...revoke, roleKeys: ["platform_admin", "platform_security"] };
    expect(opsOperatorRecoverBody.safeParse(recover).success).toBe(true);
    expect(opsOperatorRecoverBody.safeParse({ ...recover, email: "a@b.test" }).success).toBe(false);
  });

  it("requires a ticket in the fixed format on every write", () => {
    const bad = ["", "ab", "has space", "semi;colon", "a".repeat(33), "tick\u00e9", "a/b"];
    for (const ticketReference of bad) {
      expect(opsOperatorGrantBody.safeParse({ ...grantBody, ticketReference }).success).toBe(false);
      expect(
        opsOperatorRevokeBody.safeParse({ userId: UID, ticketReference, assertion }).success,
      ).toBe(false);
      expect(
        opsOperatorRecoverBody.safeParse({
          userId: UID,
          roleKeys: ["platform_admin"],
          ticketReference,
          assertion,
        }).success,
      ).toBe(false);
    }
    for (const ticketReference of ["abc", "ABC-123-def", "a".repeat(32)]) {
      expect(opsOperatorGrantBody.safeParse({ ...grantBody, ticketReference }).success).toBe(true);
    }
  });

  it("requires roleKeys to be non-empty, unique and known", () => {
    const withRoles = (roleKeys: unknown) =>
      opsOperatorGrantBody.safeParse({ ...grantBody, roleKeys });
    expect(withRoles([]).success).toBe(false);
    expect(withRoles(["platform_admin", "platform_admin"]).success).toBe(false);
    expect(withRoles(["owner"]).success).toBe(false);
    expect(withRoles(["platform_admin", "platform_support", "platform_security"]).success).toBe(
      true,
    );
    expect(OPERATOR_ROLE_KEYS).toEqual(["platform_admin", "platform_support", "platform_security"]);
    const recover = (roleKeys: unknown) =>
      opsOperatorRecoverBody.safeParse({
        userId: UID,
        roleKeys,
        ticketReference: "TICKET-123",
        assertion,
      }).success;
    expect(recover([])).toBe(false);
    expect(recover(["platform_security", "platform_security"])).toBe(false);
  });

  it("accepts an email only on grant and find requests", () => {
    expect(opsOperatorFindBody.safeParse({ email: "a@b.test" }).success).toBe(true);
    expect(opsOperatorFindBody.safeParse({ email: "" }).success).toBe(false);
    expect(opsOperatorFindBody.safeParse({ email: "a".repeat(255) }).success).toBe(false);
    expect(opsOperatorFindBody.safeParse({}).success).toBe(false);
    expect(opsOperatorsListBody.safeParse({ email: "a@b.test" }).success).toBe(false);
    expect(opsOperatorsOptionsBody.safeParse({ email: "a@b.test" }).success).toBe(false);
    expect(opsAuditEventsBody.safeParse({ email: "a@b.test" }).success).toBe(false);
    expect(opsOperatorsListBody.safeParse({}).success).toBe(true);
    expect(opsOperatorsOptionsBody.safeParse({}).success).toBe(true);
  });

  it("bounds the audit limit to 1..100 and checks the other filters", () => {
    expect(opsAuditEventsBody.safeParse({}).success).toBe(true);
    expect(opsAuditEventsBody.safeParse({ limit: 1 }).success).toBe(true);
    expect(opsAuditEventsBody.safeParse({ limit: 100 }).success).toBe(true);
    expect(opsAuditEventsBody.safeParse({ limit: 101 }).success).toBe(false);
    expect(opsAuditEventsBody.safeParse({ limit: 500 }).success).toBe(false);
    expect(opsAuditEventsBody.safeParse({ limit: 0 }).success).toBe(false);
    expect(opsAuditEventsBody.safeParse({ limit: 1.5 }).success).toBe(false);
    expect(opsAuditEventsBody.safeParse({ subjectId: "not-a-uuid" }).success).toBe(false);
    expect(
      opsAuditEventsBody.safeParse({ subjectId: UID, includeRoutine: true, cursor: "abc" }).success,
    ).toBe(true);
    expect(opsAuditEventsBody.safeParse({ cursor: "" }).success).toBe(false);
  });

  it("answers with strict shapes", () => {
    const row = {
      userId: UID,
      roles: [
        {
          roleKey: "platform_admin",
          status: "pending",
          enrolmentExpiresAt: "2026-12-08T00:00:00.000Z",
        },
      ],
      passkeyCount: 0,
      lastSignedInAt: null,
      grantedAt: "2026-12-07T00:00:00.000Z",
      revokedAt: null,
      isYou: false,
    };
    expect(opsOperatorsListResponse.safeParse({ operators: [row] }).success).toBe(true);
    // A revoked operator: the Revoked status and the date.
    expect(
      opsOperatorsListResponse.safeParse({
        operators: [
          {
            ...row,
            roles: [{ roleKey: "platform_support", status: "revoked", enrolmentExpiresAt: null }],
            revokedAt: "2026-12-08T00:00:00.000Z",
          },
        ],
      }).success,
    ).toBe(true);
    expect(opsOperatorsListResponse.safeParse({ operators: [{ ...row, extra: 1 }] }).success).toBe(
      false,
    );
    expect(opsOperatorFindResponse.safeParse({ userId: UID }).success).toBe(true);
    expect(opsOperatorFindResponse.safeParse({ userId: UID, extra: 1 }).success).toBe(false);
    const grant = {
      userId: UID,
      enrolmentCode: "ABCD",
      enrolmentExpiresAt: "2026-12-08T00:00:00Z",
    };
    expect(opsOperatorGrantResponse.safeParse(grant).success).toBe(true);
    expect(opsOperatorGrantResponse.safeParse({ ...grant, extra: 1 }).success).toBe(false);
    const recover = { enrolmentCode: "ABCD", enrolmentExpiresAt: "2026-12-08T00:00:00Z" };
    expect(opsOperatorRecoverResponse.safeParse(recover).success).toBe(true);
    expect(opsOperatorRecoverResponse.safeParse({ ...recover, userId: UID }).success).toBe(false);
    for (const error of [
      "fresh_required",
      "self",
      "already_operator",
      "last_holder",
      "enrolment_open",
    ]) {
      expect(opsOperatorErrorResponse.safeParse({ error }).success).toBe(true);
    }
    expect(opsOperatorErrorResponse.safeParse({ error: "other" }).success).toBe(false);
    const event = {
      id: "1",
      userId: UID,
      actorUserId: UID2,
      targetUserId: null,
      targetOrganisationId: null,
      targetCommunityId: null,
      action: "granted",
      roleKey: "platform_admin",
      ticketReference: "TICKET-123",
      requestId: null,
      occurredAt: "2026-12-07T00:00:00.000Z",
    };
    expect(opsAuditEventsResponse.safeParse({ events: [event], nextCursor: null }).success).toBe(
      true,
    );
    expect(
      opsAuditEventsResponse.safeParse({ events: [{ ...event, extra: 1 }], nextCursor: null })
        .success,
    ).toBe(false);
    expect(opsAuditEventsResponse.safeParse({ events: [] }).success).toBe(false);
  });

  it("no response schema has an email key, at any depth", () => {
    const responses = {
      opsOperatorsListResponse,
      opsOperatorFindResponse,
      opsOperatorGrantResponse,
      opsOperatorRecoverResponse,
      opsOperatorErrorResponse,
      opsAuditEventsResponse,
    };
    // Walk a zod 4 schema's definition and collect every object key.
    const keysOf = (schema: unknown, seen = new Set<unknown>()): string[] => {
      if (typeof schema !== "object" || schema === null || seen.has(schema)) return [];
      seen.add(schema);
      const def = (schema as { _zod?: { def?: Record<string, unknown> } })._zod?.def;
      if (def === undefined) return [];
      const keys: string[] = [];
      const shape = def.shape as Record<string, unknown> | undefined;
      if (shape !== undefined) {
        for (const [key, child] of Object.entries(shape)) {
          keys.push(key, ...keysOf(child, seen));
        }
      }
      for (const field of ["element", "innerType", "in", "out", "left", "right"]) {
        keys.push(...keysOf(def[field], seen));
      }
      for (const option of (def.options as unknown[] | undefined) ?? []) {
        keys.push(...keysOf(option, seen));
      }
      return keys;
    };
    expect(keysOf(opsOperatorsListResponse)).toContain("enrolmentExpiresAt"); // the walk sees nested keys
    for (const [name, schema] of Object.entries(responses)) {
      const keys = keysOf(schema).map((key) => key.toLowerCase());
      expect(
        keys.filter((key) => key.includes("email")),
        name,
      ).toEqual([]);
    }
  });

  it("labels every action the database allows", () => {
    const source = readFileSync(
      new URL("../../../modules/core/identity/db/schema.ts", import.meta.url),
      "utf8",
    );
    const check = /"operator_events_action",\s*sql`[^`]*?in \(([^)]*)\)`/.exec(source);
    expect(check).not.toBeNull();
    const actions = [...check![1]!.matchAll(/'([a-z_]+)'/g)].map((match) => match[1]!);
    expect(actions.length).toBeGreaterThanOrEqual(18);
    for (const action of actions) {
      expect(Object.keys(OPERATOR_ACTION_LABELS), action).toContain(action);
      expect(operatorActionLabel(action)).not.toBe(action);
    }
    expect(operatorActionLabel("a_future_action")).toBe("a_future_action");
  });
});

describe("the plan price and GST contracts", () => {
  const ticket = { ticketReference: "SUP-1234" };
  const passkey = {
    credentialId: "AQ",
    clientDataJSON: "AQ",
    authenticatorData: "AQ",
    signature: "AQ",
  };
  const org = "22222222-2222-4222-8222-222222222222";
  const change = {
    priceKey: "starter",
    amountMinor: 22050,
    expectedCurrentPriceId: "price_abc123",
    ...ticket,
    assertion: passkey,
  };

  it("pins the amount: an integer from 1 to 10,000,000 cents (setting 3)", () => {
    for (const amountMinor of [1, 22050, 10_000_000]) {
      expect(opsBillingPricesChangeBody.safeParse({ ...change, amountMinor }).success).toBe(true);
      expect(
        opsBillingPricesCreateBody.safeParse({
          priceKey: "setup_fee",
          amountMinor,
          ...ticket,
          assertion: passkey,
        }).success,
      ).toBe(true);
    }
    for (const amountMinor of [0, -1, 10_000_001, 150.5, "200", null, Number.NaN]) {
      expect(opsBillingPricesChangeBody.safeParse({ ...change, amountMinor }).success).toBe(false);
      expect(
        opsBillingPricesCreateBody.safeParse({
          priceKey: "growth",
          amountMinor,
          ...ticket,
          assertion: passkey,
        }).success,
      ).toBe(false);
    }
  });

  it("pins the GST rate: an integer from 0 to 5,000 basis points", () => {
    const body = { gstRateBps: 1000, pricesIncludeGst: false, ...ticket, assertion: passkey };
    expect(opsBillingSettingsChangeBody.safeParse(body).success).toBe(true);
    expect(opsBillingSettingsChangeBody.safeParse({ ...body, gstRateBps: 0 }).success).toBe(true);
    expect(opsBillingSettingsChangeBody.safeParse({ ...body, gstRateBps: 5000 }).success).toBe(
      true,
    );
    for (const gstRateBps of [-1, 5001, 10.5, "1000"]) {
      expect(opsBillingSettingsChangeBody.safeParse({ ...body, gstRateBps }).success).toBe(false);
    }
    expect(
      opsBillingSettingsChangeBody.safeParse({ ...body, pricesIncludeGst: "no" }).success,
    ).toBe(false);
  });

  it("every write needs a ticket in the fixed format and a passkey assertion", () => {
    const writes: [string, { safeParse(data: unknown): { success: boolean } }, object][] = [
      ["tag", opsBillingPricesTagBody, {}],
      ["change", opsBillingPricesChangeBody, change],
      ["create", opsBillingPricesCreateBody, { priceKey: "starter", amountMinor: 100 }],
      [
        "sync record",
        opsBillingPricesSyncRecordBody,
        { priceKey: "growth", stripePriceId: "price_1" },
      ],
      ["settings", opsBillingSettingsChangeBody, { gstRateBps: 1000, pricesIncludeGst: false }],
      ["apply tax rate", opsBillingOrganisationApplyTaxRateBody, { organisationId: org }],
      ["setup fee paid", opsBillingOrganisationSetupFeePaidBody, { organisationId: org }],
    ];
    for (const [name, schema, rest] of writes) {
      const valid = { ...rest, ...ticket, assertion: passkey };
      expect(schema.safeParse(valid).success, name).toBe(true);
      expect(schema.safeParse({ ...valid, extra: 1 }).success, `${name} extra`).toBe(false);
      for (const missing of ["ticketReference", "assertion"]) {
        const without: Record<string, unknown> = { ...valid };
        delete without[missing];
        expect(schema.safeParse(without).success, `${name} without ${missing}`).toBe(false);
      }
      for (const ticketReference of ["", "ab", "has space", "x".repeat(33), "SUP_1234", 7]) {
        expect(
          schema.safeParse({ ...valid, ticketReference }).success,
          `${name} ${ticketReference}`,
        ).toBe(false);
      }
    }
  });

  it("the price key is the enum, and the IDs are well formed", () => {
    expect(
      opsBillingPricesChangeBody.safeParse({ ...change, priceKey: "enterprise" }).success,
    ).toBe(false);
    expect(
      opsBillingPricesChangeBody.safeParse({ ...change, expectedCurrentPriceId: "" }).success,
    ).toBe(false);
    expect(
      opsBillingPricesChangeBody.safeParse({ ...change, expectedCurrentPriceId: "price 1;--" })
        .success,
    ).toBe(false);
    expect(opsBillingOrganisationGetBody.safeParse({ organisationId: org }).success).toBe(true);
    expect(opsBillingOrganisationGetBody.safeParse({ organisationId: "x" }).success).toBe(false);
    expect(opsBillingOrganisationGetBody.safeParse({ organisationId: org, extra: 1 }).success).toBe(
      false,
    );
  });

  it("the read and option bodies are empty and strict", () => {
    for (const schema of [
      opsBillingPricesListBody,
      opsBillingPricesSyncBody,
      opsBillingSettingsGetBody,
      opsBillingOptionsBody,
    ]) {
      expect(schema.safeParse({}).success).toBe(true);
      expect(schema.safeParse({ extra: 1 }).success).toBe(false);
    }
  });

  it("the answers are strict and the error list matches the spec", () => {
    expect(
      opsBillingPricesListResponse.safeParse({
        prices: [
          {
            priceKey: "starter",
            lookupKey: "starter_monthly",
            latest: null,
            history: [],
            olderPriceCount: 0,
            unknownPriceCount: 0,
          },
        ],
      }).success,
    ).toBe(true);
    // The history is part of every row, newest first, at most 10 entries, each strict.
    const entry = {
      stripePriceId: "price_1",
      amountMinor: 20000,
      currency: "AUD",
      reason: "changed",
      createdAt: "2026-12-06T01:00:00.000Z",
      operatorUserId: "11111111-1111-4111-8111-111111111111",
    };
    const row = {
      priceKey: "starter",
      lookupKey: "starter_monthly",
      latest: null,
      olderPriceCount: 0,
      unknownPriceCount: 0,
    };
    const listWith = (history: unknown) =>
      opsBillingPricesListResponse.safeParse({ prices: [{ ...row, history }] }).success;
    expect(listWith([entry])).toBe(true);
    expect(listWith(Array.from({ length: 10 }, () => entry))).toBe(true);
    expect(listWith(Array.from({ length: 11 }, () => entry))).toBe(false);
    expect(listWith([{ ...entry, extra: 1 }])).toBe(false);
    expect(listWith([{ ...entry, reason: "other" }])).toBe(false);
    expect(listWith([{ ...entry, operatorUserId: undefined }])).toBe(false);
    expect(opsBillingPricesListResponse.safeParse({ prices: [row] }).success).toBe(false);
    const detail = {
      organisationId: org,
      state: "ok",
      mode: "self_serve",
      planKey: "starter",
      quantity: 2,
      stripePriceId: "price_1",
      priceAmountMinor: 20000,
      taxRateCurrent: true,
      setupFeePaidAt: null,
      currentPeriodEnd: null,
    };
    expect(opsBillingOrganisationGetResponse.safeParse(detail).success).toBe(true);
    expect(
      opsBillingOrganisationGetResponse.safeParse({ ...detail, email: "a@b.test" }).success,
    ).toBe(false);
    for (const word of [
      "price_busy",
      "price_changed",
      "stripe_ahead",
      "same_amount",
      "recorded_in_stripe_only",
      "stripe_failed",
      "stripe_unknown",
      "not_tagged",
      "no_lookup_key",
      "price_exists",
      "unsupported_price",
      "already_paid",
    ]) {
      expect(OPS_BILLING_ERROR_CODES).toContain(word);
      expect(opsBillingErrorResponse.safeParse({ error: word }).success).toBe(true);
    }
    expect(opsBillingErrorResponse.safeParse({ error: "boom" }).success).toBe(false);
  });
});
