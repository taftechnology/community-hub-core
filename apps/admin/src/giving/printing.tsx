import { PrintSheet } from "@community-hub/ui";
import "@community-hub/ui/print-sheet.css";

/** The words of a receipt or statement, as the server made them: the only thing that prints. */
export function GiftSheet({ text }: { text: string }) {
  return (
    <PrintSheet className="min-w-0">
      <p className="m-0 whitespace-pre-wrap text-sm [overflow-wrap:anywhere]">{text}</p>
    </PrintSheet>
  );
}
