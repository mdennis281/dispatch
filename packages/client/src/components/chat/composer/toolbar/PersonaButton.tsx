import { Drama } from "lucide-react";
import { cn } from "../../../../lib/cn.js";
import type { ControlSize } from "../../../../lib/composerPrefs.js";
import { Button } from "../../../ui/Button.js";
import { IconButton } from "../../../ui/IconButton.js";
import { Popover } from "../../../ui/Popover.js";
import { Tooltip } from "../../../ui/Tooltip.js";
import { PersonaRows, type PersonaPicker } from "../../PersonaControl.js";

/**
 * Persona sits beside the brain because it is the same kind of
 * choice — who is answering — and its icon borrows the agent's violet
 * when one is set. Off is the normal case, so off is just the icon.
 */
export function PersonaButton({
  persona,
  size,
  phone,
}: {
  persona: PersonaPicker;
  size: ControlSize;
  phone: boolean;
}) {
  return (
    <Popover
      align="start"
      width={240}
      className="p-1"
      trigger={({ open, toggle }) => {
        const onClick = () => {
          if (!open) void persona.refresh();
          toggle();
        };
        // Colour on the svg, not the button: `cn` doesn't resolve class
        // conflicts, so a text colour beside the primitive's own is a coin
        // toss on Tailwind's emit order.
        const icon = <Drama className={cn(persona.label && "text-accent-2-hi")} />;
        return size === "md" && persona.label ? (
          <Tooltip label={`Persona — ${persona.label}`}>
            <Button
              variant="subtle"
              size={phone ? "md" : "sm"}
              leftIcon={icon}
              aria-expanded={open}
              aria-label={`Persona: ${persona.label}`}
              onClick={onClick}
            >
              <span className="max-w-[96px] truncate">{persona.label}</span>
            </Button>
          </Tooltip>
        ) : (
          <IconButton
            size={phone ? "md" : "sm"}
            tip={persona.label ? `Persona — ${persona.label}` : "Persona — off"}
            active={open}
            aria-expanded={open}
            onClick={onClick}
          >
            {icon}
          </IconButton>
        );
      }}
    >
      {(close) => <PersonaRows picker={persona} close={close} dense={!phone} />}
    </Popover>
  );
}
