/** The default length of an excerpt, in code points, before the three dots. */
export const NOTICE_EXCERPT_MAX = 160;

const NAMED_ENTITIES: Readonly<Record<string, string>> = {
  amp: "&",
  lt: "<",
  gt: ">",
  quot: '"',
  apos: "'",
  nbsp: "\u00a0",
  ndash: "\u2013",
  mdash: "\u2014",
  lsquo: "\u2018",
  rsquo: "\u2019",
  ldquo: "\u201c",
  rdquo: "\u201d",
  hellip: "\u2026",
  copy: "\u00a9",
  reg: "\u00ae",
  deg: "\u00b0",
  eacute: "\u00e9",
};

const ENTITY_RE = /&(?:#(\d{1,7})|#[xX]([0-9a-fA-F]{1,6})|([a-zA-Z][a-zA-Z0-9]{1,31}));/g;

function decodeEntity(whole: string, dec?: string, hex?: string, name?: string): string {
  if (name !== undefined) {
    return NAMED_ENTITIES[name] ?? whole;
  }
  const code = dec !== undefined ? Number.parseInt(dec, 10) : Number.parseInt(hex ?? "", 16);
  // NUL, surrogates and anything past U+10FFFF are not text: keep what was written.
  if (!Number.isInteger(code) || code === 0 || code > 0x10ffff) {
    return whole;
  }
  if (code >= 0xd800 && code <= 0xdfff) {
    return whole;
  }
  return String.fromCodePoint(code);
}

/** Decodes named and numbered entities once. An unknown one stays as written. */
export function decodeEntities(text: string): string {
  return text.replace(ENTITY_RE, decodeEntity);
}

/**
 * One line of readable text from a description (Laravel's excerpt()).
 * Script and style blocks go with their content. Every tag becomes a space, so "</p><h3>" does
 * not run two words together. Entities are decoded once, after the tags are gone, so "&lt;b&gt;"
 * reads as the text "<b>". Whitespace, including no-break spaces, collapses. A space left before
 * punctuation by an inline tag is removed. The result is cut at `max` code points plus "...".
 * It is text, never markup: callers render it as text.
 */
export function noticeExcerpt(html: string, max: number = NOTICE_EXCERPT_MAX): string {
  const noBlocks = html.replace(/<(script|style)\b[^>]*>[\s\S]*?<\/\1\s*>/gi, " ");
  const noTags = noBlocks.replace(/<[^>]*>/g, " ");
  const decoded = decodeEntities(noTags);
  const collapsed = decoded.replace(/\s+/g, " ").trim();
  const text = collapsed.replace(/ +([,.;:!?])/g, "$1");

  const points = Array.from(text);
  if (points.length <= max) {
    return text;
  }
  return `${points.slice(0, max).join("").trimEnd()}...`;
}
