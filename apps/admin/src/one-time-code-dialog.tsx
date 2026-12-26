import { Button, Dialog } from "@community-hub/ui";

// A code that is shown once: the set-up code of a reset or an issue, and the invitation code of a
// new or resent invitation. The caller holds the code in its state and nowhere else; `null` closes
// the dialog, and nothing here keeps a copy.
export function OneTimeCodeDialog({
  title,
  message,
  code,
  onClose,
  returnFocus,
}: {
  // The dialog's name, and the name of the element that holds the code.
  title: string;
  message: string;
  code: string | null;
  onClose: () => void;
  // Where focus goes when the dialog closes, when the caller knows better than the dialog.
  returnFocus?: () => HTMLElement | null | undefined;
}) {
  return (
    <Dialog
      open={code !== null}
      onOpenChange={(next) => {
        if (!next) {
          onClose();
        }
      }}
      title={title}
      description={message}
      finalFocus={() => returnFocus?.() ?? true}
      className="max-w-md"
      footer={
        <>
          <Button type="button" variant="outline" onClick={onClose}>
            Close
          </Button>
          <Button type="button" onClick={onClose}>
            Done
          </Button>
        </>
      }
    >
      <p
        role="group"
        aria-label={title}
        className="m-0 rounded-md bg-muted px-3 py-2 text-center font-mono text-lg tracking-wider break-all select-all text-foreground"
      >
        {code}
      </p>
    </Dialog>
  );
}
