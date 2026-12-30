import { htmlToMarkdown } from "@jellycube/server";

/** Jellycube's limit for a `text` field, in UTF-16 units. */
export const TEXT_MAX = 2_000;
/** The length of a summary, in code points, before the three dots. As the notice excerpt. */
export const SUMMARY_MAX = 160;

// eslint-disable-next-line no-control-regex -- Jellycube refuses these in a `text` field.
const GAPS = /[\s\u0000-\u001f\u007f]+/g;

/** `value` on one line. Jellycube refuses a line break or a control character in `text`. */
export function oneLine(value: string): string {
  const line = value.replace(GAPS, " ").trim();
  if (line.length <= TEXT_MAX) {
    return line;
  }
  let cut = "";
  for (const point of line) {
    if (cut.length + point.length > TEXT_MAX) {
      break;
    }
    cut += point;
  }
  return cut.trimEnd();
}

/** The start of a text on one line, for cards and search results. */
export function summaryOfText(text: string): string {
  const line = text.replace(GAPS, " ").trim();
  const points = Array.from(line);
  return points.length <= SUMMARY_MAX
    ? line
    : `${points.slice(0, SUMMARY_MAX).join("").trimEnd()}...`;
}

const ENTITIES: Readonly<Record<string, string>> = { amp: "&", lt: "<", gt: ">", quot: '"' };

/**
 * The same for core's cleaned HTML. The cleaner keeps eleven tags without attributes and writes
 * only these four entities. Bold and italics join their words; every other tag parts them.
 */
export function summaryOfHtml(html: string): string {
  const text = html
    .replace(/<\/?(?:strong|em)>/g, "")
    .replace(/<[^>]*>/g, " ")
    .replace(/&(amp|lt|gt|quot);/g, (whole, name: string) => ENTITIES[name] ?? whole);
  return summaryOfText(text);
}

/** Text that staff typed in a plain box, as HTML that shows the same words and line breaks. */
export function htmlOfText(text: string): string {
  const escaped = text
    .replaceAll("&", "&amp;")
    .replaceAll("<", "&lt;")
    .replaceAll(">", "&gt;")
    .replace(/\r\n?/g, "\n")
    .trim();
  return escaped
    .split(/\n[^\S\n]*(?:\n[^\S\n]*)+/)
    .map((paragraph) => `<p>${paragraph.replaceAll("\n", "<br>")}</p>`)
    .join("");
}

export interface Body {
  readonly markdown: string;
  /** The text was over Jellycube's limit, so its end is missing. */
  readonly shortened: boolean;
}

const END = "endofcommunityhubtext";

/**
 * Core's cleaned HTML as Markdown. The SDK stops a text at Jellycube's limit without saying so,
 * so a mark goes after the text: when the mark is missing at the end, the text was shortened.
 */
export function bodyOfHtml(html: string): Body {
  const marked = htmlToMarkdown(`${html}<p>${END}</p>`);
  if (marked.endsWith(END)) {
    return { markdown: marked.slice(0, -END.length).replace(/\n+$/, ""), shortened: false };
  }
  return { markdown: htmlToMarkdown(html), shortened: true };
}
