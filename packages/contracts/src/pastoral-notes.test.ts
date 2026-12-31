import { describe, expect, it } from "vitest";

import {
  pastoralNotesCreateBody,
  pastoralNotesDeleteBody,
  pastoralNotesListBody,
  pastoralNotesListResponse,
  pastoralNotesUpdateBody,
} from "./pastoral-notes.js";

const ID = "11111111-1111-4111-8111-111111111111";
const base = { communitySlug: "parish" };

describe("pastoral notes contracts", () => {
  const bodies = [
    ["list", pastoralNotesListBody, {}],
    ["create", pastoralNotesCreateBody, { body: "A visit.", noChildDetails: true }],
    [
      "update",
      pastoralNotesUpdateBody,
      { noteId: ID, version: 1, body: "A visit.", noChildDetails: true },
    ],
    ["delete", pastoralNotesDeleteBody, { noteId: ID }],
  ] as const;

  it("takes exactly one of a family and a contact, and no other field", () => {
    for (const [name, schema, fields] of bodies) {
      expect(schema.safeParse({ ...base, ...fields, householdId: ID }).success, name).toBe(true);
      expect(schema.safeParse({ ...base, ...fields, personId: ID }).success, name).toBe(true);
      for (const owners of [{}, { householdId: ID, personId: ID }]) {
        expect(schema.safeParse({ ...base, ...fields, ...owners }).success, name).toBe(false);
      }
      expect(schema.safeParse({ ...base, ...fields, personId: ID, extra: 1 }).success, name).toBe(
        false,
      );
    }
  });

  it("needs the confirmation for every write", () => {
    for (const [name, schema, fields] of bodies.slice(1, 3)) {
      const without = { ...base, ...fields, personId: ID, noChildDetails: undefined };
      expect(schema.safeParse(without).success, name).toBe(false);
      expect(schema.safeParse({ ...without, noChildDetails: false }).success, name).toBe(false);
    }
  });

  it("has no place for a user id or an email address in an answer", () => {
    const note = {
      noteId: ID,
      version: 1,
      body: "A visit.",
      writer: { kind: "member", name: null },
      createdAt: "2026-12-30T00:00:00.000Z",
      editedAt: null,
      mine: false,
    };
    const answer = { notes: [note], nextCursor: null, timeZone: "Australia/Sydney" };
    expect(pastoralNotesListResponse.safeParse(answer).success).toBe(true);
    for (const extra of [{ authorUserId: ID }, { writer: { ...note.writer, userId: ID } }]) {
      expect(
        pastoralNotesListResponse.safeParse({ ...answer, notes: [{ ...note, ...extra }] }).success,
      ).toBe(false);
    }
  });
});
