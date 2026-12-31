import { PeopleError } from "./error.js";

/** Characters in one note, counted as code points. */
export const PASTORAL_NOTE_MAX = 5_000;
/** Notes one family or contact can hold. */
export const PASTORAL_NOTE_LIMIT = 500;
export const PASTORAL_NOTE_PAGE_SIZE = 50;

/** The note as it is kept: its line breaks stay, every other control character becomes a space. */
export function cleanPastoralNote(value: unknown): string {
  if (typeof value !== "string") {
    throw new PeopleError("invalid_input");
  }
  const text = value
    .replace(/\r\n?/g, "\n")
    .replace(/(?!\n)\p{Cc}/gu, " ")
    .trim();
  const length = [...text].length;
  if (length === 0 || length > PASTORAL_NOTE_MAX) {
    throw new PeopleError("invalid_input");
  }
  return text;
}
