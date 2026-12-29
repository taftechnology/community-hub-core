import { describe, expect, it } from "vitest";

import { CommerceError } from "./error.js";
import { arrangePictures, decidePictures, isShown, type Picture } from "./pictures.js";

const file = (n: number) => `00000000-0000-4000-8000-${String(n).padStart(12, "0")}`;
const at = new Date("2027-03-10T01:00:00Z");
const decide = (
  current: readonly Picture[],
  input: Parameters<typeof arrangePictures>[1],
  shown = true,
) =>
  decidePictures(current, {
    shown,
    input,
    actorUserId: file(99),
    at,
    productId: file(98),
    newId: () => file(97),
  });
const refusal = (work: () => unknown): string => {
  try {
    work();
  } catch (error) {
    if (error instanceof CommerceError) {
      return `${error.code}:${error.field ?? ""}`;
    }
    throw error;
  }
  return "done";
};

describe("a product's pictures", () => {
  it("shows them for Active and Sold out only", () => {
    expect(["draft", "active", "sold_out", "inactive"].map(isShown)).toEqual([
      false,
      true,
      true,
      false,
    ]);
  });

  it("takes one main picture and 12 more, each file once", () => {
    const gallery = Array.from({ length: 12 }, (_, n) => ({ fileId: file(n + 1) }));
    expect(arrangePictures([], { main: { fileId: file(20), alt: "  " }, gallery })).toHaveLength(
      13,
    );
    expect(
      refusal(() => arrangePictures([], { gallery: [...gallery, { fileId: file(30) }] })),
    ).toBe("invalid_input:");
    expect(
      refusal(() =>
        arrangePictures([], { main: { fileId: file(1) }, gallery: [{ fileId: file(1) }] }),
      ),
    ).toBe("picture_invalid:gallery");
    expect(refusal(() => arrangePictures([], { main: { fileId: "x" } }))).toBe("invalid_input:");
    expect(
      refusal(() => arrangePictures([], { main: { fileId: file(1), alt: "a".repeat(201) } })),
    ).toBe("invalid_input:");
  });

  it("asks for the confirmation of a shown product's new picture, and forgets it off show", () => {
    const main = { fileId: file(1) };
    expect(refusal(() => decide([], { main }))).toBe("confirm_no_children:noChildrenConfirmed");
    const [kept] = decide([], { main, noChildrenConfirmed: true });
    expect(kept!.confirmedBy).toBe(file(99));
    // Kept as it is without the box; a new one asks again.
    expect(decide([kept!], {})).toHaveLength(1);
    expect(refusal(() => decide([kept!], { gallery: [{ fileId: file(2) }] }))).toBe(
      "confirm_no_children:noChildrenConfirmed",
    );
    expect(decide([kept!], {}, false)[0]).toMatchObject({ confirmedAt: null, confirmedBy: null });
    expect(refusal(() => decide([], {}))).toBe("done");
  });
});
