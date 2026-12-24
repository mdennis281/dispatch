import { Drawer } from "../../../layout/Drawer.js";
import { OptionsMenu, type OptionsMenuProps } from "./OptionsMenu.js";

/**
 * The same options surface as the pointer popover, as a bottom `Drawer`: a thumb-sized
 * target list at the bottom of the screen beats a floating menu, and it's the same shape as
 * the nav's More sheet. The CONTENT is `OptionsMenu` either way, so the two can't drift.
 */
export function OptionsSheet(props: OptionsMenuProps) {
  const { moreOpen, setMoreOpen } = props.menu;
  const close = () => setMoreOpen(false);
  return (
    <Drawer
      open={moreOpen}
      enabled
      onClose={close}
      side="bottom"
      label="Composer options"
      className="max-h-[76dvh] flex-col overflow-hidden rounded-t-lg border-t border-line-strong bg-overlay/98 backdrop-blur-md"
    >
      {/* `min-h-0`: a flex child's default `min-height: auto` is its content,
          so without it the list refuses to shrink under the sheet's `max-h`
          and scrolls the page instead of itself. */}
      <div className="cm-scroll min-h-0 w-full overflow-y-auto p-1.5 pb-[calc(var(--dp-bottom-nav-space)+0.375rem)]">
        <OptionsMenu {...props} close={close} dense={false} />
      </div>
    </Drawer>
  );
}
