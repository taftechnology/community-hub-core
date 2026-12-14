import type * as React from "react";
import { Search } from "lucide-react";
import { Input } from "@community-hub/ui";

/**
 * A text input with a search icon inside its left edge. It passes every prop to the input, so a
 * `Field` around it can still name and describe the input.
 */
export function SearchInput({ className, ...props }: React.ComponentProps<typeof Input>) {
  return (
    <div className="relative">
      <Search
        aria-hidden="true"
        className="pointer-events-none absolute left-3 top-1/2 size-4 -translate-y-1/2 text-muted-foreground"
      />
      <Input className={className ? `pl-9 ${className}` : "pl-9"} {...props} />
    </div>
  );
}
