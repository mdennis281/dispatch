import { Settings2, SlidersHorizontal } from "lucide-react";
import { IconButton } from "../../../ui/IconButton.js";
import { Popover } from "../../../ui/Popover.js";
import { OptionsMenu, type OptionsMenuProps } from "../options/OptionsMenu.js";

/**
 * The options menu, and the one control that is never optional: it
 * holds every control at every width, so it is both the way back
 * from a toolbar you've emptied and the home of whatever the row
 * couldn't fit. Same content either way — a sheet on touch, a
 * popover on a pointer.
 */
export function OptionsButton({ options, phone }: { options: OptionsMenuProps; phone: boolean }) {
  const { menu, evicted } = options;
  if (phone) {
    return (
      <IconButton
        size="md"
        tip="Composer options"
        active={menu.moreOpen}
        onClick={() => {
          menu.setMoreView("root");
          menu.setMoreOpen(true);
        }}
      >
        <SlidersHorizontal />
      </IconButton>
    );
  }
  return (
    <Popover
      align="end"
      width={280}
      className="p-1"
      trigger={({ open, toggle }) => (
        <IconButton
          tip={
            evicted
              ? `Composer options — ${evicted} won't fit`
              : "Composer options"
          }
          active={open}
          onClick={() => {
            // Always reopen on the root list; a menu that remembers it
            // was left three levels deep is a menu you have to escape.
            menu.setMoreView("root");
            toggle();
          }}
        >
          <Settings2 />
        </IconButton>
      )}
    >
      {(close) => <OptionsMenu {...options} close={close} dense />}
    </Popover>
  );
}
