// The plain text of an item's email (spec docs/specs/2026-12-23-announcement-email.md, "The
// email"). The HTML is the module's cleaned HTML. One pass over it, so no input makes it slow.
import { decodeEntities } from "./notices-excerpt.js";

/** The item's own text in an email, in characters. */
export const TEXT_MAX = 5_000;

const PARAGRAPHS = new Set(["p", "h1", "h2", "h3", "h4", "h5", "h6", "ul", "ol", "div"]);
const DROPPED = new Set(["script", "style"]);
const HREF_RE = /\shref\s*=\s*(?:"([^"]*)"|'([^']*)')/i;
const NAME_RE = /^\/?[a-zA-Z][a-zA-Z0-9]*/;

/** Where the tag that opens at `from` closes, skipping quoted values; -1 when it never does. */
function tagEnd(html: string, from: number): number {
  let quote = "";
  for (let i = from + 1; i < html.length; i += 1) {
    const c = html[i];
    if (quote !== "") {
      quote = c === quote ? "" : quote;
    } else if (c === '"' || c === "'") {
      quote = c;
    } else if (c === ">") {
      return i;
    }
  }
  return -1;
}

function linkAddress(tag: string): string | null {
  const found = HREF_RE.exec(tag);
  const address = decodeEntities(found?.[1] ?? found?.[2] ?? "").trim();
  return /^(https?:\/\/|mailto:)/i.test(address) ? address : null;
}

/**
 * Headings, paragraphs and list items become lines, a link shows its address, entities are
 * decoded, and everything else is dropped.
 */
export function htmlToText(html: string): string {
  const lines: string[] = [];
  let line = "";
  let bullet = false;
  let inItem = false;
  // The open link: its text on earlier lines, and where it starts on this one.
  let link: { address: string; before: string; from: number } | null = null;

  const end = (blank: boolean): void => {
    if (link !== null) {
      link.before += `${line.slice(link.from)} `;
      link.from = 0;
    }
    const text = decodeEntities(line).replace(/\s+/g, " ").trim();
    line = "";
    if (text !== "") {
      lines.push(bullet ? `- ${text}` : text);
      bullet = false;
    }
    if (blank && lines.length > 0 && lines[lines.length - 1] !== "") {
      lines.push("");
    }
  };

  let at = 0;
  while (at < html.length) {
    const open = html.indexOf("<", at);
    if (open === -1) {
      line += html.slice(at);
      break;
    }
    line += html.slice(at, open);
    if (html.startsWith("<!--", open)) {
      const close = html.indexOf("-->", open + 4);
      if (close === -1) {
        break;
      }
      at = close + 3;
      continue;
    }
    const name = NAME_RE.exec(html.slice(open + 1, open + 12))?.[0]?.toLowerCase();
    if (name === undefined) {
      // A "<" that opens no tag is text.
      line += "<";
      at = open + 1;
      continue;
    }
    const close = tagEnd(html, open);
    if (close === -1) {
      break;
    }
    at = close + 1;
    const closing = name.startsWith("/");
    const tag = closing ? name.slice(1) : name;
    if (!closing && DROPPED.has(tag)) {
      const stop = new RegExp(`</${tag}`, "ig");
      stop.lastIndex = at;
      const found = stop.exec(html);
      if (found === null) {
        break;
      }
      const after = html.indexOf(">", found.index);
      at = after === -1 ? html.length : after + 1;
    } else if (tag === "br") {
      end(false);
    } else if (tag === "li") {
      // The list's own tags leave the blank line; items follow each other.
      end(false);
      inItem = !closing;
      bullet = !closing;
    } else if (PARAGRAPHS.has(tag)) {
      // A paragraph inside a list item is part of that item.
      end(!inItem);
    } else if (tag === "a" && !closing) {
      const address = linkAddress(html.slice(open, close + 1));
      link = address === null ? null : { address, before: "", from: line.length };
    } else if (tag === "a" && link !== null) {
      if (decodeEntities(link.before + line.slice(link.from)).trim() !== link.address) {
        // No two blank lines follow each other.
        const last = lines[lines.length - 1] === "" ? lines.length - 2 : lines.length - 1;
        if (line.trim() === "" && link.before.trim() !== "" && last >= 0) {
          // The link's text ended its line before the link closed.
          lines[last] += ` (${link.address})`;
        } else {
          line += ` (${link.address.replace(/&/g, "&amp;")})`;
        }
      }
      link = null;
    }
  }
  end(false);
  while (lines[lines.length - 1] === "") {
    lines.pop();
  }
  return lines.join("\n");
}

/** At most `max` characters, cut at a word when there is one. */
export function cutAtWord(
  text: string,
  max: number,
): { readonly text: string; readonly cut: boolean } {
  const points = Array.from(text);
  if (points.length <= max) {
    return { text, cut: false };
  }
  const head = points.slice(0, max + 1);
  let space = head.length - 1;
  while (space > 0 && !/\s/.test(head[space]!)) {
    space -= 1;
  }
  return {
    text: head
      .slice(0, space > 0 ? space : max)
      .join("")
      .trimEnd(),
    cut: true,
  };
}

/** The finished body: the sender adds only its own closing lines. */
export function announcementBody(parts: {
  readonly title: string;
  /** An event's date, time and place. */
  readonly details: readonly string[];
  readonly text: string;
  readonly links: readonly string[];
  readonly website: string | null;
}): string {
  const website = parts.website === null || parts.website === "" ? null : parts.website;
  const { text, cut } = cutAtWord(parts.text, TEXT_MAX);
  const rest = website === null ? "Ask us for the rest" : "Read the rest on our website";
  const links = website === null ? parts.links : [...parts.links, `Our website: ${website}`];
  return [parts.title, parts.details.join("\n"), cut ? `${text}\n${rest}` : text, links.join("\n")]
    .filter((block) => block !== "")
    .join("\n\n");
}
