import { MembershipError } from "./error.js";

/** One line of text: runs of space and control characters become one space. Null when empty. */
export function line(value: string | null | undefined, max: number): string | null {
  const text = (value ?? "").replace(/[\s\p{Cc}]+/gu, " ").trim();
  if ([...text].length > max) {
    throw new MembershipError("invalid_input");
  }
  return text === "" ? null : text;
}

/** Text that keeps its line breaks and loses every other control character. */
export function paragraph(value: string | null | undefined, max: number): string | null {
  const text = (value ?? "")
    .replace(/\r\n?/g, "\n")
    .replace(/(?!\n)\p{Cc}/gu, " ")
    .trim();
  if ([...text].length > max) {
    throw new MembershipError("invalid_input");
  }
  return text === "" ? null : text;
}
