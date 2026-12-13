import { describe, expect, it } from "vitest";

import {
  SUPPORT_CATEGORIES,
  SUPPORT_CURSOR_MAX,
  SUPPORT_MESSAGE_MAX,
  SUPPORT_SUBJECT_MAX,
  supportCloseBody,
  supportCreateBody,
  supportCreateResponse,
  supportGetBody,
  supportGetResponse,
  supportListBody,
  supportListResponse,
  supportRemoveTextBody,
  supportReplyBody,
  supportReplyResponse,
} from "./support.js";

const REQUEST = "00000000-0000-4000-8000-0000000000a1";
const MESSAGE = "00000000-0000-4000-8000-0000000000b1";
const REFERENCE = "SR-7KQ4-M2XD-9H3W";
const ISO = "2026-12-10T10:00:00.000Z";

function create(extra: Record<string, unknown> = {}): Record<string, unknown> {
  return {
    communitySlug: "parish-of-st-mary",
    category: "problem",
    subject: "The Groups list will not load",
    message: "It spins and nothing appears.",
    confirmedNoPersonalDetails: true,
    ...extra,
  };
}

describe("support contracts", () => {
  it("lists the five categories", () => {
    expect([...SUPPORT_CATEGORIES]).toEqual(["question", "problem", "access", "billing", "other"]);
    for (const category of SUPPORT_CATEGORIES) {
      expect(supportCreateBody.safeParse(create({ category })).success).toBe(true);
    }
    expect(supportCreateBody.safeParse(create({ category: "refund" })).success).toBe(false);
    expect(supportCreateBody.safeParse(create({ category: "PROBLEM" })).success).toBe(false);
  });

  it("accepts a well-formed create body and refuses a missing slug", () => {
    expect(supportCreateBody.safeParse(create()).success).toBe(true);
    const without = create();
    delete without.communitySlug;
    expect(supportCreateBody.safeParse(without).success).toBe(false);
    expect(supportCreateBody.safeParse(create({ communitySlug: "" })).success).toBe(false);
  });

  it("pin 22: a subject of 151 and a message of 5,001 code points are refused, 150 and 5,000 accepted", () => {
    expect(SUPPORT_SUBJECT_MAX).toBe(150);
    expect(SUPPORT_MESSAGE_MAX).toBe(5000);
    expect(supportCreateBody.safeParse(create({ subject: "a".repeat(150) })).success).toBe(true);
    expect(supportCreateBody.safeParse(create({ subject: "a".repeat(151) })).success).toBe(false);
    expect(supportCreateBody.safeParse(create({ message: "a".repeat(5000) })).success).toBe(true);
    expect(supportCreateBody.safeParse(create({ message: "a".repeat(5001) })).success).toBe(false);
    expect(supportReplyBody.safeParse(replyBody({ message: "a".repeat(5001) })).success).toBe(
      false,
    );
    // Emoji count as one code point each, not two.
    expect(supportCreateBody.safeParse(create({ subject: "\u{1F600}".repeat(150) })).success).toBe(
      true,
    );
    expect(supportCreateBody.safeParse(create({ subject: "\u{1F600}".repeat(151) })).success).toBe(
      false,
    );
    expect(supportCreateBody.safeParse(create({ message: "\u{1F600}".repeat(5000) })).success).toBe(
      true,
    );
  });

  it("measures the trimmed text and refuses an empty one", () => {
    expect(supportCreateBody.safeParse(create({ subject: "" })).success).toBe(false);
    expect(supportCreateBody.safeParse(create({ subject: "   " })).success).toBe(false);
    expect(supportCreateBody.safeParse(create({ message: " \n\t " })).success).toBe(false);
    expect(supportCreateBody.safeParse(create({ subject: `  ${"a".repeat(150)}  ` })).success).toBe(
      true,
    );
    // A "\r\n" is stored as one character, so 5,100 raw characters that become 3,400 still fit.
    expect(supportCreateBody.safeParse(create({ message: "a\r\n".repeat(1700) })).success).toBe(
      true,
    );
    expect(supportCreateBody.safeParse(create({ subject: 42 })).success).toBe(false);
    expect(supportCreateBody.safeParse(create({ message: null })).success).toBe(false);
  });

  it("pin 41: a create body carrying userId, orgId, status or authorKind is refused", () => {
    expect(supportCreateBody.safeParse(create()).success).toBe(true);
    for (const extra of [
      { userId: REQUEST },
      { orgId: REQUEST },
      { status: "closed" },
      { authorKind: "operator" },
      { reference: REFERENCE },
    ]) {
      expect(supportCreateBody.safeParse(create(extra)).success).toBe(false);
    }
    expect(supportReplyBody.safeParse(replyBody({ userId: REQUEST })).success).toBe(false);
    expect(supportListBody.safeParse({ communitySlug: "p", status: "open" }).success).toBe(false);
    expect(supportGetBody.safeParse({ communitySlug: "p", requestId: REQUEST, x: 1 }).success).toBe(
      false,
    );
    expect(
      supportCloseBody.safeParse({ communitySlug: "p", requestId: REQUEST, status: "closed" })
        .success,
    ).toBe(false);
  });

  it("pin 42: create and reply need confirmedNoPersonalDetails to be exactly true", () => {
    expect(supportCreateBody.safeParse(create()).success).toBe(true);
    const missing = create();
    delete missing.confirmedNoPersonalDetails;
    expect(supportCreateBody.safeParse(missing).success).toBe(false);
    expect(supportCreateBody.safeParse(create({ confirmedNoPersonalDetails: false })).success).toBe(
      false,
    );
    expect(
      supportCreateBody.safeParse(create({ confirmedNoPersonalDetails: "true" })).success,
    ).toBe(false);
    expect(supportCreateBody.safeParse(create({ confirmedNoPersonalDetails: 1 })).success).toBe(
      false,
    );
    expect(supportCreateBody.safeParse(create({ confirmedNoPersonalDetails: null })).success).toBe(
      false,
    );

    expect(supportReplyBody.safeParse(replyBody()).success).toBe(true);
    const replyMissing = replyBody();
    delete replyMissing.confirmedNoPersonalDetails;
    expect(supportReplyBody.safeParse(replyMissing).success).toBe(false);
    expect(
      supportReplyBody.safeParse(replyBody({ confirmedNoPersonalDetails: false })).success,
    ).toBe(false);
    expect(
      supportReplyBody.safeParse(replyBody({ confirmedNoPersonalDetails: "true" })).success,
    ).toBe(false);
  });

  it("limits the list cursor to 1,024 characters and accepts no cursor", () => {
    expect(SUPPORT_CURSOR_MAX).toBe(1024);
    expect(supportListBody.safeParse({ communitySlug: "p" }).success).toBe(true);
    expect(
      supportListBody.safeParse({ communitySlug: "p", cursor: "a".repeat(1024) }).success,
    ).toBe(true);
    expect(
      supportListBody.safeParse({ communitySlug: "p", cursor: "a".repeat(1025) }).success,
    ).toBe(false);
    expect(supportListBody.safeParse({ communitySlug: "p", cursor: "" }).success).toBe(false);
    expect(supportListBody.safeParse({ communitySlug: "p", cursor: 5 }).success).toBe(false);
  });

  it("needs a request id that is a uuid on get, reply and close", () => {
    expect(supportGetBody.safeParse({ communitySlug: "p", requestId: REQUEST }).success).toBe(true);
    expect(supportCloseBody.safeParse({ communitySlug: "p", requestId: REQUEST }).success).toBe(
      true,
    );
    for (const requestId of ["", "not-a-uuid", 7, undefined]) {
      expect(supportGetBody.safeParse({ communitySlug: "p", requestId }).success).toBe(false);
      expect(supportCloseBody.safeParse({ communitySlug: "p", requestId }).success).toBe(false);
      expect(supportReplyBody.safeParse(replyBody({ requestId })).success).toBe(false);
    }
  });

  it("pin 32: describes the five answers, strictly, with the reference in its format", () => {
    expect(
      supportCreateResponse.safeParse({
        id: REQUEST,
        reference: REFERENCE,
        status: "open",
        createdAt: ISO,
      }).success,
    ).toBe(true);
    for (const reference of [
      "SR-7KQ4-M2XD-9H3",
      "sr-7kq4-m2xd-9h3w",
      "SR-7KQ4-M2XD-9H3I",
      "SR-7KQ4-M2XD-9H3W-1234",
      `SR-${"A".repeat(37)}`,
    ]) {
      expect(
        supportCreateResponse.safeParse({
          id: REQUEST,
          reference,
          status: "open",
          createdAt: ISO,
        }).success,
      ).toBe(false);
    }
    // The reference also fits the ops ticket pattern.
    expect(REFERENCE).toMatch(/^[A-Za-z0-9-]{3,32}$/);
    expect(
      supportCreateResponse.safeParse({
        id: REQUEST,
        reference: REFERENCE,
        status: "answered",
        createdAt: ISO,
      }).success,
    ).toBe(true);
    expect(
      supportCreateResponse.safeParse({
        id: REQUEST,
        reference: REFERENCE,
        status: "pending",
        createdAt: ISO,
      }).success,
    ).toBe(false);

    const summary = {
      id: REQUEST,
      reference: REFERENCE,
      category: "problem",
      subject: "A subject",
      status: "closed",
      createdAt: ISO,
      updatedAt: ISO,
    };
    expect(supportListResponse.safeParse({ requests: [summary], nextCursor: null }).success).toBe(
      true,
    );
    expect(
      supportListResponse.safeParse({ requests: [{ ...summary, extra: 1 }], nextCursor: "abc" })
        .success,
    ).toBe(false);
    expect(
      supportGetResponse.safeParse({
        request: { ...summary, closedAt: ISO, subjectRemoved: null },
        messages: [
          { id: MESSAGE, author: "you", body: "Hello", removed: null, createdAt: ISO },
          { id: REQUEST, author: "support", body: "Hi", removed: null, createdAt: ISO },
        ],
      }).success,
    ).toBe(true);
    // Removed text: null subject and body with their markers.
    const removed = { by: "support", at: ISO };
    expect(
      supportGetResponse.safeParse({
        request: { ...summary, subject: null, closedAt: null, subjectRemoved: removed },
        messages: [{ id: MESSAGE, author: "you", body: null, removed, createdAt: ISO }],
      }).success,
    ).toBe(true);
    expect(
      supportListResponse.safeParse({
        requests: [{ ...summary, subject: null, status: "answered" }],
        nextCursor: null,
      }).success,
    ).toBe(true);
    expect(
      supportGetResponse.safeParse({
        request: { ...summary, closedAt: null, subjectRemoved: null },
        messages: [
          {
            id: MESSAGE,
            author: "support",
            body: "Hello",
            removed: null,
            createdAt: ISO,
            authorUserId: REQUEST,
          },
        ],
      }).success,
    ).toBe(false);
    // The message schema has no user-id field of any name.
    const messageShape = (
      supportGetResponse.shape.messages.element as unknown as { shape: Record<string, unknown> }
    ).shape;
    expect(Object.keys(messageShape).sort()).toEqual([
      "author",
      "body",
      "createdAt",
      "id",
      "removed",
    ]);
    expect(Object.keys(messageShape).some((key) => /user/i.test(key))).toBe(false);
    expect(supportReplyResponse.safeParse({ id: MESSAGE, createdAt: ISO }).success).toBe(true);
    expect(supportReplyResponse.safeParse({ id: MESSAGE }).success).toBe(false);
  });
});

describe("support remove text contract", () => {
  const body = (extra: Record<string, unknown> = {}, target: unknown = { kind: "subject" }) => ({
    communitySlug: "parish-of-st-mary",
    requestId: REQUEST,
    target,
    ...extra,
  });

  it("accepts exactly the two target shapes", () => {
    expect(supportRemoveTextBody.safeParse(body()).success).toBe(true);
    expect(
      supportRemoveTextBody.safeParse(body({}, { kind: "message", messageId: MESSAGE })).success,
    ).toBe(true);
    for (const target of [
      { kind: "message" },
      { kind: "message", messageId: "not-a-uuid" },
      { kind: "subject", messageId: MESSAGE },
      { kind: "request" },
      { kind: "message", messageId: MESSAGE, extra: 1 },
      {},
      "subject",
      null,
    ]) {
      expect(
        supportRemoveTextBody.safeParse(body({}, target)).success,
        JSON.stringify(target),
      ).toBe(false);
    }
    const missing: Record<string, unknown> = body();
    delete missing.target;
    expect(supportRemoveTextBody.safeParse(missing).success).toBe(false);
  });

  it("is strict: no user, organisation, community, author or status in the body", () => {
    for (const extra of [
      { userId: REQUEST },
      { orgId: REQUEST },
      { communityId: REQUEST },
      { authorKind: "operator" },
      { status: "closed" },
    ]) {
      expect(supportRemoveTextBody.safeParse(body(extra)).success).toBe(false);
    }
  });
});

function replyBody(extra: Record<string, unknown> = {}): Record<string, unknown> {
  return {
    communitySlug: "parish-of-st-mary",
    requestId: REQUEST,
    message: "One more detail about the problem.",
    confirmedNoPersonalDetails: true,
    ...extra,
  };
}
