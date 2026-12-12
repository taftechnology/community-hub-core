import { describe, expect, it } from "vitest";

import { noticeExcerpt } from "./notices-excerpt.js";

const LONE_SURROGATE_RE = /[\uD800-\uDBFF](?![\uDC00-\uDFFF])|(?<![\uD800-\uDBFF])[\uDC00-\uDFFF]/;

describe("noticeExcerpt: plain text", () => {
  it("turns markup into plain text with one space between blocks", () => {
    expect(noticeExcerpt("<p>First line</p><p>Second <strong>bold</strong> line</p>")).toBe(
      "First line Second bold line",
    );
    expect(noticeExcerpt("<h2>Heading</h2><ul><li>One</li><li>Two</li></ul>")).toBe(
      "Heading One Two",
    );
    expect(noticeExcerpt("Line one<br>Line two<br/>Line three")).toBe(
      "Line one Line two Line three",
    );
  });

  it("decodes &amp;, &nbsp; and numeric entities", () => {
    expect(noticeExcerpt("<p>Tom &amp; Jerry</p>")).toBe("Tom & Jerry");
    expect(noticeExcerpt("<p>pray&nbsp;for&nbsp;&nbsp;us</p>")).toBe("pray for us");
    expect(noticeExcerpt("<p>It&#39;s &#x27;fine&#x27; &quot;really&quot;</p>")).toBe(
      "It's 'fine' \"really\"",
    );
    expect(noticeExcerpt("<p>4&ndash;8 January &mdash; all welcome</p>")).toBe(
      "4\u20138 January \u2014 all welcome",
    );
  });

  it("gives the literal text <b> for &lt;b&gt;, not a tag that is then dropped", () => {
    expect(noticeExcerpt("<p>Write &lt;b&gt; for bold</p>")).toBe("Write <b> for bold");
  });

  it("decodes once: &amp;lt; stays the text &lt;", () => {
    expect(noticeExcerpt("<p>&amp;lt;b&amp;gt;</p>")).toBe("&lt;b&gt;");
  });

  it("leaves an unknown or out-of-range entity as written", () => {
    expect(noticeExcerpt("<p>&notanentity; &#0; &#xD800; &#x110000;</p>")).toBe(
      "&notanentity; &#0; &#xD800; &#x110000;",
    );
  });

  it("collapses all whitespace, including no-break spaces and newlines", () => {
    expect(noticeExcerpt("  <p>a \n\t b\u00a0\u00a0c</p>\n\n<p>d</p>  ")).toBe("a b c d");
  });

  it("removes the space a tag leaves before punctuation", () => {
    expect(noticeExcerpt("<p>See <em>the parish office</em>!</p>")).toBe("See the parish office!");
    expect(noticeExcerpt("<p><strong>NOYE</strong>, then <em>more</em>; and: <b>so</b>.</p>")).toBe(
      "NOYE, then more; and: so.",
    );
  });

  it("gives an empty string for nothing", () => {
    expect(noticeExcerpt("")).toBe("");
    expect(noticeExcerpt("<p></p><p><br></p>")).toBe("");
  });
});

describe("noticeExcerpt: script and style", () => {
  it("leaves no text from a style block or a script block", () => {
    expect(
      noticeExcerpt(
        "<style>.flyer{color:red}</style><p>Parish picnic</p><script>alert(1)</script>",
      ),
    ).toBe("Parish picnic");
    expect(noticeExcerpt("<SCRIPT type='x'>var a = 1;\nvar b = 2;</SCRIPT><p>Hi</p>")).toBe("Hi");
    expect(noticeExcerpt("<p>A</p><style media='all'>\n p { x: y }\n</style><p>B</p>")).toBe("A B");
  });
});

describe("noticeExcerpt: length", () => {
  it("keeps exactly 160 code points and cuts 161 with three dots", () => {
    const at = "a".repeat(160);
    expect(noticeExcerpt(`<p>${at}</p>`)).toBe(at);
    expect(noticeExcerpt(`<p>${at}b</p>`)).toBe(`${at}...`);
  });

  it("cuts a 400-character body to at most 163 characters ending in ...", () => {
    const out = noticeExcerpt(`<p>${"word ".repeat(80)}</p>`);
    expect(out.length).toBeLessThanOrEqual(163);
    expect(out.endsWith("...")).toBe(true);
  });

  it("ports Laravel's long-notice case: 300 words stay within 163 characters and end in ...", () => {
    const out = noticeExcerpt(`<p>${"word ".repeat(300)}</p>`);
    expect(out.length).toBeLessThanOrEqual(163);
    expect(out.endsWith("...")).toBe(true);
    // the space at the cut is dropped, so the dots follow the last word
    expect(out.endsWith("word...")).toBe(true);
  });

  it("cuts on a code point, never in the middle of an emoji pair", () => {
    const out = noticeExcerpt(`<p>${"\u{1F600}".repeat(200)}</p>`);
    expect(LONE_SURROGATE_RE.test(out)).toBe(false);
    expect(Array.from(out)).toHaveLength(163);
    expect(out).toBe(`${"\u{1F600}".repeat(160)}...`);
  });

  it("takes the limit as an argument", () => {
    expect(noticeExcerpt("<p>abcdefghij</p>", 4)).toBe("abcd...");
    expect(noticeExcerpt("<p>abcd</p>", 4)).toBe("abcd");
  });
});

describe("noticeExcerpt: Laravel NoticeExcerptTest", () => {
  it("sends a preview as plain text", () => {
    const html =
      '<div style="max-width:760px">\n' +
      "    <p>Let us come together to remember and pray for&nbsp;our loved ones.</p><h3>Two Masses</h3>\n" +
      '    <img src="/storage/media/flyer.png" alt="flyer" />\n' +
      "</div>";
    expect(noticeExcerpt(html)).toBe(
      "Let us come together to remember and pray for our loved ones. Two Masses",
    );
  });

  it("does not leak style or script contents", () => {
    expect(
      noticeExcerpt(
        "<style>.flyer{color:red}</style><p>Parish picnic</p><script>alert(1)</script>",
      ),
    ).toBe("Parish picnic");
  });

  it("does not leave a space before punctuation that followed a tag", () => {
    const html =
      "<p>Registrations are open for the <strong>National Oblate Youth Encounter (NOYE)</strong>, " +
      "held from <strong>4&ndash;8 January 2027</strong>. See <em>the parish office</em>!</p>";
    expect(noticeExcerpt(html)).toBe(
      "Registrations are open for the National Oblate Youth Encounter (NOYE), held from 4\u20138 January 2027. See the parish office!",
    );
  });
});

describe("noticeExcerpt: pins", () => {
  it("pin 25: the excerpt is plain text, never markup", () => {
    const out = noticeExcerpt("<p>Hello <strong>there</strong></p><img src=x onerror=alert(1)>");
    expect(out).toBe("Hello there");
    expect(out).not.toContain("<");
    expect(out).not.toContain(">");
  });

  it("pin 25: style and script blocks leave no text in the excerpt", () => {
    const out = noticeExcerpt("<style>.a{b:c}</style><p>Kept</p><script>doEvil()</script>");
    expect(out).toBe("Kept");
    expect(out).not.toContain("doEvil");
    expect(out).not.toContain(".a{b:c}");
  });

  it("pin 25: an excerpt is at most 160 characters plus three dots", () => {
    const out = noticeExcerpt(`<p>${"x".repeat(1000)}</p>`);
    expect(Array.from(out)).toHaveLength(163);
    expect(out.endsWith("...")).toBe(true);
  });
});
