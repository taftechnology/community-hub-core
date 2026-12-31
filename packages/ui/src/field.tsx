import * as React from "react";

import { cn } from "./lib/utils.js";

export interface FieldProps {
  label: string;
  help?: string;
  error?: string;
  /** Set to false where the screen already announces this same error itself. */
  announceError?: boolean;
  className?: string;
  children: React.ReactElement;
}

// Long enough for a focus move made after the error was drawn to have happened.
const ANNOUNCE_DELAY_MS = 100;
// The copy is then removed, so reading the page finds the error once.
const ANNOUNCE_CLEAR_MS = 1000;

/**
 * Says an error that appears or changes, without moving focus. Silent when focus has just
 * arrived in the field: the control's description already says it.
 */
function useErrorAnnouncement(error: string | undefined) {
  const fieldRef = React.useRef<HTMLDivElement>(null);
  const labelRef = React.useRef<HTMLLabelElement>(null);
  const focusedAt = React.useRef(Number.NEGATIVE_INFINITY);
  const [announcement, setAnnouncement] = React.useState("");

  React.useEffect(() => {
    setAnnouncement("");
    if (!error) {
      return;
    }
    const shownAt = performance.now();
    let clear: ReturnType<typeof setTimeout> | undefined;
    const say = setTimeout(() => {
      const justFocused =
        fieldRef.current?.contains(document.activeElement) === true &&
        focusedAt.current >= shownAt - ANNOUNCE_DELAY_MS;
      if (justFocused) {
        return;
      }
      setAnnouncement(`${labelRef.current?.textContent ?? ""}: ${error}`);
      clear = setTimeout(() => setAnnouncement(""), ANNOUNCE_CLEAR_MS);
    }, ANNOUNCE_DELAY_MS);
    return () => {
      clearTimeout(say);
      clearTimeout(clear);
    };
  }, [error]);

  function onFocus(event: React.FocusEvent<HTMLDivElement>) {
    if (!event.currentTarget.contains(event.relatedTarget)) {
      focusedAt.current = performance.now();
    }
  }

  return { fieldRef, labelRef, onFocus, announcement };
}

function Field({ label, help, error, announceError = true, className, children }: FieldProps) {
  const child = React.Children.only(children) as React.ReactElement<{
    id?: string;
    "aria-describedby"?: string;
    "aria-invalid"?: boolean | "true" | "false" | "grammar" | "spelling";
  }>;

  const { fieldRef, labelRef, onFocus, announcement } = useErrorAnnouncement(
    announceError ? error : undefined,
  );
  const generatedId = React.useId();
  const controlId = child.props.id ?? generatedId;
  const helpId = help ? `${controlId}-help` : undefined;
  const errorId = error ? `${controlId}-error` : undefined;

  const existingDescribedBy = child.props["aria-describedby"]?.trim();
  const describedByParts = [existingDescribedBy, helpId, errorId].filter(Boolean);
  const describedBy = describedByParts.length > 0 ? describedByParts.join(" ") : undefined;

  const childProps: Record<string, unknown> = {
    id: controlId,
  };

  if (describedBy !== undefined) {
    childProps["aria-describedby"] = describedBy;
  }

  if (error) {
    childProps["aria-invalid"] = true;
  }

  return (
    <div
      ref={fieldRef}
      onFocus={onFocus}
      data-slot="field"
      className={cn("grid gap-1 min-w-0 content-start", className)}
    >
      <label
        ref={labelRef}
        htmlFor={controlId}
        data-slot="field-label"
        className="text-[15px] leading-[22px] font-semibold text-foreground"
      >
        {label}
      </label>
      {React.cloneElement(child, childProps)}
      {help ? (
        <p
          id={helpId}
          data-slot="field-help"
          className="text-[13px] leading-[18px] text-muted-foreground m-0"
        >
          {help}
        </p>
      ) : null}
      {error ? (
        <p
          id={errorId}
          data-slot="field-error"
          className="flex items-start gap-1 text-sm leading-5 text-destructive-ink"
        >
          {error}
        </p>
      ) : null}
      <span aria-live="polite" aria-atomic="true" className="sr-only">
        {announcement}
      </span>
    </div>
  );
}

export { Field };
