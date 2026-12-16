import { describe, expect, it } from "vitest";

import {
  normaliseSupportReference,
  opsSupportAnswerBody,
  opsSupportAnswerResponse,
  opsSupportCloseBody,
  opsSupportCountsBody,
  opsSupportCountsResponse,
  opsSupportFindBody,
  opsSupportFindResponse,
  opsSupportListBody,
  opsSupportListResponse,
  opsSupportOpenBody,
  opsSupportOpenResponse,
  opsSupportOptionsBody,
  opsSupportRemoveTextBody,
} from "./ops-support.js";
import { SUPPORT_MESSAGE_MAX } from "./support.js";

const ORG = "00000000-0000-4000-8000-0000000000c1";
const COMMUNITY = "00000000-0000-4000-8000-0000000000c2";
const REQUEST = "00000000-0000-4000-8000-0000000000a1";
const MESSAGE = "00000000-0000-4000-8000-0000000000b1";
const REFERENCE = "SR-7KQ4-M2XD-9H3W";
const ISO = "2026-12-12T10:00:00.000Z";

const assertion = {
  credentialId: "Y3JlZA",
  clientDataJSON: "Y2xpZW50",
  authenticatorData: "YXV0aA",
  signature: "c2ln",
};

const row = {
  orgId: ORG,
  communityId: COMMUNITY,
  id: REQUEST,
  reference: REFERENCE,
  organisationName: "Example Parish Group",
  organisationSlug: "example-parish-group",
  communityName: "Parish of Example",
  communitySlug: "parish-of-example",
  category: "problem",
  status: "open",
  createdAt: ISO,
  updatedAt: ISO,
};

function withAssertion(body: Record<string, unknown>): Record<string, unknown> {
  return { ...body, assertion };
}

// Every field an operator body must refuse because the server decides it.
const FORBIDDEN_EXTRAS: Record<string, unknown>[] = [
  { communityId: COMMUNITY },
  { userId: ORG },
  { authorKind: "operator" },
  { status: "closed" },
];

describe("ops support request bodies", () => {
  it("list: an optional status and cursor, nothing else", () => {
    expect(opsSupportListBody.safeParse({}).success).toBe(true);
    for (const status of ["open", "answered", "closed"]) {
      expect(opsSupportListBody.safeParse({ status }).success).toBe(true);
    }
    expect(opsSupportListBody.safeParse({ status: "OPEN" }).success).toBe(false);
    expect(opsSupportListBody.safeParse({ status: "all" }).success).toBe(false);
    expect(opsSupportListBody.safeParse({ cursor: "abc" }).success).toBe(true);
    expect(opsSupportListBody.safeParse({ cursor: "" }).success).toBe(false);
    expect(opsSupportListBody.safeParse({ cursor: "a".repeat(1025) }).success).toBe(false);
    for (const extra of [{ communityId: COMMUNITY }, { userId: ORG }, { orgId: ORG }]) {
      expect(opsSupportListBody.safeParse(extra).success).toBe(false);
    }
  });

  it("counts: an empty strict body, and one whole number for each status", () => {
    expect(opsSupportCountsBody.safeParse({}).success).toBe(true);
    expect(opsSupportCountsBody.safeParse({ status: "open" }).success).toBe(false);
    const counts = { open: 3, answered: 0, closed: 12 };
    expect(opsSupportCountsResponse.safeParse({ counts }).success).toBe(true);
    // Every status must be there, and nothing but the counts: no row data.
    expect(opsSupportCountsResponse.safeParse({ counts: { open: 1, answered: 1 } }).success).toBe(
      false,
    );
    expect(opsSupportCountsResponse.safeParse({ counts: { ...counts, extra: 1 } }).success).toBe(
      false,
    );
    expect(opsSupportCountsResponse.safeParse({ counts: { ...counts, open: -1 } }).success).toBe(
      false,
    );
    expect(opsSupportCountsResponse.safeParse({ counts: { ...counts, open: 1.5 } }).success).toBe(
      false,
    );
    expect(opsSupportCountsResponse.safeParse({ counts, requests: [] }).success).toBe(false);
  });

  it("options: an empty strict body", () => {
    expect(opsSupportOptionsBody.safeParse({}).success).toBe(true);
    expect(opsSupportOptionsBody.safeParse({ orgId: ORG }).success).toBe(false);
  });

  it("every write refuses an extra communityId, userId, authorKind or status", () => {
    const bodies: [string, { safeParse: (v: unknown) => { success: boolean } }, object][] = [
      ["open", opsSupportOpenBody, { orgId: ORG, requestId: REQUEST }],
      ["answer", opsSupportAnswerBody, { orgId: ORG, requestId: REQUEST, message: "Hello" }],
      ["close", opsSupportCloseBody, { orgId: ORG, requestId: REQUEST }],
      [
        "remove text",
        opsSupportRemoveTextBody,
        { orgId: ORG, requestId: REQUEST, target: { kind: "subject" } },
      ],
    ];
    for (const [name, schema, base] of bodies) {
      expect(schema.safeParse(withAssertion({ ...base })).success, name).toBe(true);
      for (const extra of FORBIDDEN_EXTRAS) {
        expect(schema.safeParse(withAssertion({ ...base, ...extra })).success, name).toBe(false);
      }
      // The passkey assertion is required, and is strict itself.
      expect(schema.safeParse({ ...base }).success, `${name} without assertion`).toBe(false);
      expect(
        schema.safeParse({ ...base, assertion: { ...assertion, extra: 1 } }).success,
        `${name} loose assertion`,
      ).toBe(false);
      expect(
        schema.safeParse(withAssertion({ ...base, orgId: "not-a-uuid" })).success,
        `${name} orgId`,
      ).toBe(false);
      expect(
        schema.safeParse(withAssertion({ ...base, requestId: "not-a-uuid" })).success,
        `${name} requestId`,
      ).toBe(false);
    }
    // The two finders and the list refuse them too.
    for (const extra of FORBIDDEN_EXTRAS) {
      expect(opsSupportFindBody.safeParse({ reference: REFERENCE, ...extra }).success).toBe(false);
    }
    // The list takes a status filter of its own, but never a community, user or author.
    for (const extra of FORBIDDEN_EXTRAS.filter((value) => !("status" in value))) {
      expect(opsSupportListBody.safeParse(extra).success).toBe(false);
    }
  });

  it("find: normalises spaces, dashes and case to the canonical reference", () => {
    for (const typed of [
      "SR-7KQ4-M2XD-9H3W",
      "sr-7kq4-m2xd-9h3w",
      "  SR 7KQ4 M2XD 9H3W  ",
      "SR7KQ4M2XD9H3W",
      "7KQ4-M2XD-9H3W",
      "7kq4 m2xd 9h3w",
      "7KQ4M2XD9H3W",
      "SR--7KQ4--M2XD 9H3W",
    ]) {
      const parsed = opsSupportFindBody.safeParse({ reference: typed });
      expect(parsed.success, typed).toBe(true);
      expect(parsed.success && parsed.data.reference, typed).toBe(REFERENCE);
    }
    expect(normaliseSupportReference("sr 7kq4 m2xd 9h3w")).toBe(REFERENCE);
  });

  it("find: refuses anything that is not 12 characters of the reference alphabet", () => {
    for (const typed of [
      "",
      "SR-",
      "SR-7KQ4-M2XD-9H3",
      "SR-7KQ4-M2XD-9H3WX",
      "SR-7KQ4-M2XD-9H3I",
      "SR-7KQ4-M2XD-9H3L",
      "SR-7KQ4-M2XD-9H3O",
      "SR-7KQ4-M2XD-9H3U",
      "SR-7KQ4-M2XD-9H3!",
      "XX-7KQ4-M2XD-9H3W",
      "SR-SR-7KQ4-M2XD-9H3W",
      "7KQ4-M2XD-9H3WSR",
      "SR-7KQ4-M2XD-9H3W\u0000",
      "SR-7KQ4-M2XD-9H3W/../",
      "a".repeat(65),
    ]) {
      expect(opsSupportFindBody.safeParse({ reference: typed }).success, typed).toBe(false);
    }
    expect(opsSupportFindBody.safeParse({ reference: 42 }).success).toBe(false);
    expect(opsSupportFindBody.safeParse({}).success).toBe(false);
    expect(opsSupportFindBody.safeParse({ reference: REFERENCE, extra: 1 }).success).toBe(false);
  });

  it("every canonical reference the module can make still matches the ticket pattern", () => {
    expect(REFERENCE).toMatch(/^[A-Za-z0-9-]{3,32}$/);
    const alphabet = "0123456789ABCDEFGHJKMNPQRSTVWXYZ";
    expect(alphabet.length).toBe(32);
    const all = `SR-${alphabet.slice(0, 4)}-${alphabet.slice(12, 16)}-${alphabet.slice(28)}`;
    expect(normaliseSupportReference(all)).toBe(all);
    expect(all).toMatch(/^[A-Za-z0-9-]{3,32}$/);
  });

  it("answer: 5,000 code points are accepted and 5,001 refused, counted after trimming", () => {
    const body = (message: unknown) => withAssertion({ orgId: ORG, requestId: REQUEST, message });
    expect(SUPPORT_MESSAGE_MAX).toBe(5000);
    expect(opsSupportAnswerBody.safeParse(body("a".repeat(5000))).success).toBe(true);
    expect(opsSupportAnswerBody.safeParse(body("a".repeat(5001))).success).toBe(false);
    expect(opsSupportAnswerBody.safeParse(body("\u{1F600}".repeat(5000))).success).toBe(true);
    expect(opsSupportAnswerBody.safeParse(body("\u{1F600}".repeat(5001))).success).toBe(false);
    expect(opsSupportAnswerBody.safeParse(body(`  ${"a".repeat(5000)}  `)).success).toBe(true);
    expect(opsSupportAnswerBody.safeParse(body("a\r\n".repeat(1700))).success).toBe(true);
    expect(opsSupportAnswerBody.safeParse(body("")).success).toBe(false);
    expect(opsSupportAnswerBody.safeParse(body(" \n\t ")).success).toBe(false);
    expect(opsSupportAnswerBody.safeParse(body(null)).success).toBe(false);
    expect(opsSupportAnswerBody.safeParse(body(42)).success).toBe(false);
    // Control characters are left to the server's own check, as for a staff message (the contract
    // counts code points only), so a body with one still parses here.
    expect(opsSupportAnswerBody.safeParse(body("before\u0007after")).success).toBe(true);
  });

  it("remove text: the target is exactly a subject or a message of the request", () => {
    const body = (target: unknown) => withAssertion({ orgId: ORG, requestId: REQUEST, target });
    expect(opsSupportRemoveTextBody.safeParse(body({ kind: "subject" })).success).toBe(true);
    expect(
      opsSupportRemoveTextBody.safeParse(body({ kind: "message", messageId: MESSAGE })).success,
    ).toBe(true);
    for (const target of [
      { kind: "message" },
      { kind: "message", messageId: "nope" },
      { kind: "subject", messageId: MESSAGE },
      { kind: "request" },
      { kind: "message", messageId: MESSAGE, extra: 1 },
      {},
      "subject",
      null,
    ]) {
      expect(opsSupportRemoveTextBody.safeParse(body(target)).success, JSON.stringify(target)).toBe(
        false,
      );
    }
    expect(
      opsSupportRemoveTextBody.safeParse(withAssertion({ orgId: ORG, requestId: REQUEST })).success,
    ).toBe(false);
  });
});

describe("ops support request responses", () => {
  it("list and find parse the spec's row, and refuse an extra or a missing field", () => {
    expect(opsSupportListResponse.safeParse({ requests: [row], nextCursor: null }).success).toBe(
      true,
    );
    expect(opsSupportListResponse.safeParse({ requests: [], nextCursor: "abc" }).success).toBe(
      true,
    );
    expect(
      opsSupportFindResponse.safeParse({ requests: [row, { ...row, orgId: COMMUNITY }] }).success,
    ).toBe(true);
    expect(opsSupportFindResponse.safeParse({ requests: [] }).success).toBe(true);
    // The names fall back to the slug when the platform row is gone.
    expect(
      opsSupportListResponse.safeParse({
        requests: [
          {
            ...row,
            organisationName: null,
            organisationSlug: null,
            communityName: null,
            communitySlug: null,
            status: "answered",
          },
        ],
        nextCursor: null,
      }).success,
    ).toBe(true);
    for (const bad of [
      { ...row, subject: "A subject" },
      { ...row, userId: ORG },
      { ...row, status: "deleted" },
      { ...row, reference: "SR-7KQ4" },
    ]) {
      expect(opsSupportListResponse.safeParse({ requests: [bad], nextCursor: null }).success).toBe(
        false,
      );
    }
    const withoutOrg: Record<string, unknown> = { ...row };
    delete withoutOrg.orgId;
    expect(
      opsSupportListResponse.safeParse({ requests: [withoutOrg], nextCursor: null }).success,
    ).toBe(false);
    expect(opsSupportListResponse.safeParse({ requests: [row] }).success).toBe(false);
  });

  it("open parses a thread with staff and support messages and removed text", () => {
    const request = {
      ...row,
      subject: "A subject",
      subjectRemoved: null,
      closedAt: null,
    };
    expect(
      opsSupportOpenResponse.safeParse({
        request,
        messages: [
          { id: MESSAGE, author: "staff", body: "Hello", removed: null, createdAt: ISO },
          { id: REQUEST, author: "support", body: "Hi", removed: null, createdAt: ISO },
        ],
      }).success,
    ).toBe(true);
    const removed = { by: "support", at: ISO };
    expect(
      opsSupportOpenResponse.safeParse({
        request: {
          ...request,
          subject: null,
          subjectRemoved: { by: "staff", at: ISO },
          closedAt: ISO,
        },
        messages: [{ id: MESSAGE, author: "staff", body: null, removed, createdAt: ISO }],
      }).success,
    ).toBe(true);
    // A tenant-side author name is not an ops author.
    expect(
      opsSupportOpenResponse.safeParse({
        request,
        messages: [{ id: MESSAGE, author: "you", body: "x", removed: null, createdAt: ISO }],
      }).success,
    ).toBe(false);
    expect(
      opsSupportOpenResponse.safeParse({
        request,
        messages: [],
        extra: 1,
      }).success,
    ).toBe(false);
    expect(
      opsSupportOpenResponse.safeParse({
        request: { ...request, closedAt: undefined },
        messages: [],
      }).success,
    ).toBe(false);
  });

  it("no ops message or request schema has a user-id field of any name", () => {
    const messageShape = (
      opsSupportOpenResponse.shape.messages.element as unknown as { shape: Record<string, unknown> }
    ).shape;
    expect(Object.keys(messageShape).sort()).toEqual([
      "author",
      "body",
      "createdAt",
      "id",
      "removed",
    ]);
    expect(
      opsSupportOpenResponse.safeParse({
        request: { ...row, subject: null, subjectRemoved: null, closedAt: null },
        messages: [
          {
            id: MESSAGE,
            author: "support",
            body: "Hi",
            removed: null,
            createdAt: ISO,
            authorUserId: ORG,
          },
        ],
      }).success,
    ).toBe(false);
    for (const schema of [opsSupportOpenResponse.shape.request, opsSupportAnswerResponse]) {
      const keys = Object.keys((schema as unknown as { shape: Record<string, unknown> }).shape);
      expect(keys.filter((key) => /user/i.test(key))).toEqual([]);
    }
  });

  it("answer returns an id and a time and nothing else", () => {
    expect(opsSupportAnswerResponse.safeParse({ id: MESSAGE, createdAt: ISO }).success).toBe(true);
    expect(
      opsSupportAnswerResponse.safeParse({ id: MESSAGE, createdAt: ISO, status: "answered" })
        .success,
    ).toBe(false);
    expect(opsSupportAnswerResponse.safeParse({ id: MESSAGE }).success).toBe(false);
  });
});
