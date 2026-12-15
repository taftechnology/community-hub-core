import { useCallback, useState } from "react";

import { FormBuilder } from "./form-builder";
import { FormsPage } from "./forms";

// The Forms screen: the list, or the builder on one form. Which of them shows lives in this
// screen's state, never in the address bar. Going back to the list reads it again.

type Mode = { readonly kind: "list" } | { readonly kind: "builder"; readonly id: string | null };

export function FormsScreen() {
  const [mode, setMode] = useState<Mode>({ kind: "list" });
  const leave = useCallback(() => {
    setMode({ kind: "list" });
  }, []);

  if (mode.kind === "builder") {
    return <FormBuilder key={mode.id ?? "new"} editingId={mode.id} onLeave={leave} />;
  }
  return (
    <FormsPage
      onCreate={() => {
        setMode({ kind: "builder", id: null });
      }}
      onEdit={(id) => {
        setMode({ kind: "builder", id });
      }}
    />
  );
}
