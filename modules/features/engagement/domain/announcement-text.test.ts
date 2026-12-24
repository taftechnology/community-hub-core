import { describe, expect, it } from "vitest";

import { announcementBody, cutAtWord, htmlToText, TEXT_MAX } from "./announcement-text.js";
import { sanitiseServiceTimesHtml } from "./sanitise.js";

describe("htmlToText", () => {
  it("makes headings, paragraphs and list items into lines", () => {
    expect(
      htmlToText(
        "<h2>Sunday</h2><p>Mass at <strong>9</strong>.<br>Tea after.</p>" +
          "<ul><li><p>Bring a plate</p></li><li>Bring <em>a friend</em></li></ul><p>Bye</p>",
      ),
    ).toBe("Sunday\n\nMass at 9.\nTea after.\n\n- Bring a plate\n- Bring a friend\n\nBye");
  });

  it("shows a link's address", () => {
    expect(
      htmlToText(`<p>See <a href="https://example.org/a?b=1&amp;c=2">the roster</a>.</p>`),
    ).toBe("See the roster (https://example.org/a?b=1&c=2).");
    expect(htmlToText(`<p><a href="https://example.org/">https://example.org/</a></p>`)).toBe(
      "https://example.org/",
    );
    expect(htmlToText(`<p><a href="javascript:alert(1)">click</a></p>`)).toBe("click");
  });

  it("keeps the address of a link that runs over more than one line", () => {
    const link = (inside: string) => `<a href="https://example.test/x?a=1&amp;b=2">${inside}</a>`;
    const address = "(https://example.test/x?a=1&b=2)";
    expect(htmlToText(`<p>${link("one<br>two")}</p>`)).toBe(`one\ntwo ${address}`);
    expect(htmlToText(link("<p>one</p>"))).toBe(`one ${address}`);
    expect(htmlToText(`${link("<p>one</p><p>two</p>")}<p>after</p>`)).toBe(
      `one\n\ntwo ${address}\n\nafter`,
    );
    expect(htmlToText(`<p>${link("https://example.test/x?a=1&amp;b=2<br>")}</p>`)).toBe(
      "https://example.test/x?a=1&b=2",
    );
  });

  it("decodes entities once, and drops scripts, styles, comments and other tags", () => {
    expect(
      htmlToText(
        "<p>Fish &amp; chips &lt;b&gt; &#8217;</p><script>alert('<p>x</p>')</script>" +
          "<style>p{}</style><!-- <p>hidden</p> --><p><span data-x='>'>ok</span></p>",
      ),
    ).toBe("Fish & chips <b> \u2019\n\nok");
  });

  it("reads what the sanitiser keeps", () => {
    expect(
      htmlToText(sanitiseServiceTimesHtml("<h1>A & B</h1><script>x</script><ol><li>one</li></ol>")),
    ).toBe("A & B\n\n- one");
  });

  it("is not slow on hostile input", () => {
    const started = Date.now();
    for (const input of [
      "<".repeat(200_000),
      "<a ".repeat(60_000),
      `<a href="${"x".repeat(200_000)}`,
      "<!--".repeat(50_000),
      "<script>".repeat(30_000),
      `<p>${" ".repeat(200_000)}x</p>`,
      "</".repeat(100_000),
      "&".repeat(200_000),
    ]) {
      htmlToText(input);
    }
    expect(Date.now() - started).toBeLessThan(2_000);
  });
});

describe("cutAtWord", () => {
  it("leaves text of 5,000 characters alone", () => {
    const text = "a".repeat(TEXT_MAX);
    expect(cutAtWord(text, TEXT_MAX)).toEqual({ text, cut: false });
  });

  it("cuts longer text at a word", () => {
    const words = "word ".repeat(1_100).trim();
    const result = cutAtWord(words, TEXT_MAX);
    expect(result.cut).toBe(true);
    expect(result.text.length).toBeLessThanOrEqual(TEXT_MAX);
    expect(result.text.endsWith("word")).toBe(true);
    expect(result.text.length).toBeGreaterThan(TEXT_MAX - 5);
  });

  it("keeps a word that ends exactly at the limit, and never splits a character", () => {
    expect(cutAtWord("abc def", 3)).toEqual({ text: "abc", cut: true });
    expect(cutAtWord("abc def", 5)).toEqual({ text: "abc", cut: true });
    expect(cutAtWord("\u{1F600}".repeat(4), 2)).toEqual({ text: "\u{1F600}\u{1F600}", cut: true });
  });
});

describe("announcementBody", () => {
  const long = `${"word ".repeat(1_100)}end`;

  it("puts the title, details, text, links and website in order", () => {
    expect(
      announcementBody({
        title: "Fete",
        details: ["Sunday"],
        text: "Come along.",
        links: ["Tickets: https://tickets.example.test/"],
        website: "https://parish.example.test",
      }),
    ).toBe(
      "Fete\n\nSunday\n\nCome along.\n\nTickets: https://tickets.example.test/\n" +
        "Our website: https://parish.example.test",
    );
  });

  it("says where to read the rest", () => {
    const parts = { title: "T", details: [], text: long, links: [] };
    expect(announcementBody({ ...parts, website: "https://p.example.test" })).toContain(
      "\nRead the rest on our website\n\nOur website: https://p.example.test",
    );
    const without = announcementBody({ ...parts, website: null });
    expect(without.endsWith("\nAsk us for the rest")).toBe(true);
    expect(without).not.toContain("website");
  });
});
