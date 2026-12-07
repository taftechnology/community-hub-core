import { Menu } from "@base-ui/react/menu";

/** Intentionally unnamed menu trigger for axe must-fail coverage; not re-exported from the package. */
export function UnnamedMenuTrigger() {
  return (
    <Menu.Root>
      <Menu.Trigger>
        <svg aria-hidden="true" width="16" height="16" />
      </Menu.Trigger>
    </Menu.Root>
  );
}
