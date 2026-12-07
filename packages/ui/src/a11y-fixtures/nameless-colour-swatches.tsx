import { Radio } from "@base-ui/react/radio";
import { RadioGroup } from "@base-ui/react/radio-group";

/** Colour-only swatches with no text name, for axe must-fail coverage; not re-exported from the package. */
export function NamelessColourSwatches() {
  return (
    <RadioGroup aria-label="Colour" defaultValue="blue">
      <Radio.Root value="blue" className="size-5 bg-tone-blue-tint" />
      <Radio.Root value="green" className="size-5 bg-tone-green-tint" />
    </RadioGroup>
  );
}
