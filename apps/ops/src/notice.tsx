import {
  useCallback,
  useEffect,
  useId,
  useRef,
  useState,
  type ReactNode,
  type RefObject,
} from "react";
import { Alert } from "@community-hub/ui";

// A message that follows an action. Focus moves to it when it appears, or to the field it is about,
// so a keyboard or screen-reader user lands on the answer.
export type Notice = {
  id: number;
  text: string;
  tone: "success" | "error";
  // Extra lines of detail under the text.
  detail?: string[];
  focusTarget?: (() => HTMLElement | null) | undefined;
};

export function useNotice() {
  const [notice, setNotice] = useState<Notice | undefined>(undefined);
  const counter = useRef(0);
  const noticeId = useId();
  const noticeRef = useRef<HTMLDivElement>(null);

  const say = useCallback(
    (
      text: string,
      tone: Notice["tone"],
      options?: { detail?: string[]; focusTarget?: () => HTMLElement | null },
    ) => {
      counter.current += 1;
      setNotice({
        id: counter.current,
        text,
        tone,
        ...(options?.detail ? { detail: options.detail } : {}),
        focusTarget: options?.focusTarget,
      });
    },
    [],
  );

  const clear = useCallback(() => setNotice(undefined), []);

  useEffect(() => {
    if (!notice) {
      return;
    }
    const target = notice.focusTarget?.() ?? noticeRef.current;
    target?.focus();
  }, [notice]);

  return { notice, say, clear, noticeId, noticeRef };
}

export type NoticeAlertProps = {
  notice: Notice | undefined;
  noticeId: string;
  noticeRef: RefObject<HTMLDivElement | null>;
  children?: ReactNode;
};

export function NoticeAlert({ notice, noticeId, noticeRef, children }: NoticeAlertProps) {
  if (!notice) {
    return null;
  }
  return (
    <Alert
      key={notice.id}
      id={noticeId}
      ref={noticeRef}
      tabIndex={-1}
      role={notice.tone === "success" ? "status" : "alert"}
      variant={notice.tone === "success" ? "default" : "destructive"}
      className="outline-none focus-visible:outline-2 focus-visible:outline-offset-2 focus-visible:outline-ring"
    >
      <p className="m-0">{notice.text}</p>
      {notice.detail?.map((line) => (
        <p key={line} className="m-0 mt-1">
          {line}
        </p>
      ))}
      {children}
    </Alert>
  );
}

// `Field`'s `error` prop cannot be passed as undefined, so a field with no message spreads nothing.
export function errorProp(message: string | undefined): { error?: string } {
  return message === undefined ? {} : { error: message };
}
