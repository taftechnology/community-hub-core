import { htmlToMarkdown } from "@jellycube/server";
import { describe, expect, it } from "vitest";

import { idFromSlug, slugFromId } from "./slug.js";
import { bodyOfHtml, htmlOfText, oneLine, summaryOfHtml, summaryOfText } from "./text.js";

describe("summaries", () => {
  it("joins bold words and parts the blocks", () => {
    const html = "<h1>Lent</h1><p>Fri<strong>day</strong>, 6<br>&lt;b&gt; &amp;amp;</p>";
    expect(summaryOfHtml(html)).toBe("Lent Friday, 6 <b> &amp;");
  });

  it("cuts after 160 characters, never inside an emoji", () => {
    expect(summaryOfText("a".repeat(160))).toBe("a".repeat(160));
    expect(summaryOfText("\u{1f389}".repeat(161))).toBe(`${"\u{1f389}".repeat(160)}...`);
  });
});

describe("oneLine", () => {
  it("drops breaks and control characters, and stops at Jellycube's limit", () => {
    expect(oneLine(" a\u0000\n\tb\u2028c ")).toBe("a b c");
    const cut = oneLine("\u{1f389}".repeat(1_500));
    expect(cut).toBe("\u{1f389}".repeat(1_000));
  });
});

describe("htmlOfText", () => {
  it("keeps typed marks, single breaks and paragraphs", () => {
    expect(htmlOfText("a < b & c\r\nd\n \n\ne\n")).toBe("<p>a &lt; b &amp; c<br>d</p><p>e</p>");
  });
});

/** The same numbers on every run. */
function randomNumbers(seed: number): (below: number) => number {
  let state = seed;
  return (below) => {
    state = (Math.imul(state, 1_103_515_245) + 12_345) & 0x7fffffff;
    return Math.floor((state / 0x80000000) * below);
  };
}

describe("bodyOfHtml", () => {
  it("gives the SDK's own Markdown for core's eleven tags", () => {
    const next = randomNumbers(20_261_231);
    const words = ["Mass", "9:00 am", "*", "1.", "#", "&lt;b&gt;", "a_b", "\u{1f389}", " ", "-"];
    const pick = (from: readonly string[]) => from[next(from.length)] ?? "";
    const inline = (): string => {
      const word = Array.from({ length: 1 + next(4) }, () => pick(words)).join(pick(["", " "]));
      return pick([word, `<strong>${word}</strong>`, `<em>${word}</em>`, `${word}<br>`]);
    };
    const run = () => Array.from({ length: next(4) }, inline).join("");
    const block = (): string => {
      const tag = pick(["p", "h1", "h2", "h3", "h4", "ul", "ol"]);
      const inside =
        tag === "ul" || tag === "ol" ? `<li>${run()}</li><li><p>${run()}</p></li>` : run();
      return `<${tag}>${inside}</${tag}>`;
    };
    for (let count = 0; count < 3_000; count += 1) {
      const html = Array.from({ length: next(5) }, block).join("");
      expect(bodyOfHtml(html), html).toEqual({
        markdown: htmlToMarkdown(html),
        shortened: false,
      });
    }
  });
});

describe("addresses", () => {
  it("turns an id into an address and back, and refuses anything else", () => {
    const id = "0A000000-0000-4000-8000-00000000000F";
    expect(idFromSlug(slugFromId(id))).toBe(id.toLowerCase());
    for (const slug of ["", "service-times", id, `${id.toLowerCase()}-1`, "' or 1=1"]) {
      expect(idFromSlug(slug)).toBeNull();
    }
  });
});
