import { Combobox } from "@base-ui/react/combobox";

/** Intentionally unnamed combobox input for axe must-fail coverage; not re-exported from the package. */
export function UnnamedCombobox() {
  return (
    <Combobox.Root items={["Youth", "Choir"]}>
      <Combobox.Input />
    </Combobox.Root>
  );
}
