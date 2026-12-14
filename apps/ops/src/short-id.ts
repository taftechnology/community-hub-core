/** How many characters of an ID the console shows. The full ID stays in `title` and copy values. */
const SHORT_ID_LENGTH = 12;

export function shortId(id: string): string {
  return id.slice(0, SHORT_ID_LENGTH);
}
