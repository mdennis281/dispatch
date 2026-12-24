import type { ReactNode } from "react";
import {
  Map as MapIcon,
  Zap,
  Pencil,
  Circle,
  SlidersHorizontal,
  BellOff,
  ShieldOff,
  Check,
  ChevronsUpDown,
  Plus,
  RotateCcw,
  ShieldQuestion,
} from "lucide-react";
import type { ModeConfig } from "@dispatch/shared";
import { BUILTIN_MODE_CONFIGS, BUILTIN_MODE_PERMISSION, permissionLevelLabel } from "@dispatch/shared";
import { Popover, MenuItem } from "../ui/Popover.js";
import type { SelectInherit } from "../ui/Select.js";
import { Tooltip } from "../ui/Tooltip.js";
import { cn } from "../../lib/cn.js";
import { useReadOnly } from "../../stores/auth.js";
import { useLayoutMode } from "../../stores/layout.js";
import { openPermissions } from "../../stores/permissions.js";

/**
 * Mode and permission posture, as ONE control.
 *
 * They were a segmented Plan/Auto/Edit strip plus a separate posture menu, and
 * they always wrote the same field: `chat.modeId` is one string, resolved
 * server-side through `ModeConfig.permissionMode` or the broker's builtin map.
 * Two widgets over one value could show a state the value cannot have — pick
 * "bypass" and the segmented control matched none of its three segments, so all
 * three rendered unselected and the row claimed no mode was set at all.
 *
 * One trigger, one menu, two labelled sections. Flat rather than a submenu
 * because the whole list is about six rows, and `Popover` cannot nest (a child
 * portals to `document.body`, which the parent's outside-click test doesn't
 * recognise as inside — see ui/Popover). The cost is that Plan/Auto/Edit is now
 * two taps instead of one; the benefit is ~130px back in a row that had none,
 * and a control that can state what it's set to.
 */

/**
 * The canonical modes — everything else is a posture.
 *
 * `default` is in here because it is what `POST /api/chats` stamps on every new
 * chat. Left out, a brand-new chat fell through every branch below: `isPosture`
 * was true so the trigger wore the accent tint that is supposed to mean "you
 * have left the rails", `modeLabel` bottomed out at the raw id and rendered a
 * lowercase "default", and it appeared in NEITHER menu section — so switching
 * away from it was a one-way door. It is a real mode the broker understands
 * (`BUILTIN_MODE_PERMISSION`), not the absence of one.
 */
export const PRIMARY_MODE_IDS = ["default", "plan", "auto", "edit"];

const PRIMARY_MODE_LABEL: Record<string, string> = {
  default: "Default",
  plan: "Plan",
  auto: "Auto",
  edit: "Edit",
};

const MODE_ICONS: Record<string, ReactNode> = {
  default: <Circle />,
  plan: <MapIcon />,
  auto: <Zap />,
  edit: <Pencil />,
};

/**
 * Built-in permission postures the SessionBroker understands via its mode-id
 * fallback map even without a stored ModeConfig.
 */
const BUILTIN_POSTURES: { id: string; name: string; icon: ReactNode; hint: string }[] = [
  { id: "dontAsk", name: "Don't ask", icon: <BellOff />, hint: permissionLevelLabel("dontAsk") },
  { id: "bypass", name: "Bypass", icon: <ShieldOff />, hint: permissionLevelLabel("bypassPermissions") },
];

/** The built-in ids the pickers offer. The broker knows more spellings (`yolo`, `ask`). */
export const OFFERED_BUILTIN_IDS = [...PRIMARY_MODE_IDS, ...BUILTIN_POSTURES.map((b) => b.id)];

/** Would the broker resolve this mode id to anything? */
export function isKnownModeId(modes: ModeConfig[], modeId: string): boolean {
  return (
    modes.some((m) => m.id === modeId) ||
    modeId in BUILTIN_MODE_PERMISSION
  );
}

/**
 * What the active mode is called. Exported because the composer's compaction
 * measurement has to re-run when this string changes — the label moves the
 * row's natural width without moving its box, so no ResizeObserver fires.
 */
export function modeLabel(modes: ModeConfig[], modeId: string): string {
  return (
    modes.find((m) => m.id === modeId)?.name ??
    PRIMARY_MODE_LABEL[modeId] ??
    BUILTIN_POSTURES.find((b) => b.id === modeId)?.name ??
    // The built-in modes that are a full record rather than a bare posture —
    // `global` is one, and without this the composer bottomed out at the raw
    // id and labelled the global chat's badge "global" in lowercase.
    BUILTIN_MODE_CONFIGS[modeId]?.name ??
    modeId
  );
}

/** The postures on offer: configured ones first, then the builtins they don't shadow. */
function posturesOf(modes: ModeConfig[]) {
  const out: { id: string; name: string; icon: ReactNode; hint: string }[] = [
    ...modes
      .filter((m) => !PRIMARY_MODE_IDS.includes(m.id))
      .map((m) => ({
        id: m.id,
        name: m.name,
        icon: <SlidersHorizontal /> as ReactNode,
        hint: permissionLevelLabel(m.permissionMode),
      })),
    ...BUILTIN_POSTURES.filter((b) => !modes.some((m) => m.id === b.id)),
  ];
  return out;
}

/** What a mode id asks about, in a word or three. */
function levelHint(modes: ModeConfig[], id: string): string | undefined {
  const level = modes.find((m) => m.id === id)?.permissionMode ?? BUILTIN_MODE_PERMISSION[id];
  return level && permissionLevelLabel(level);
}

/**
 * The menu body on its own, so the composer's options surface can drill into
 * mode IN PLACE. It can't open this control's own popover from in there: a
 * nested `Popover` portals to `document.body`, which the outer surface's
 * outside-click test reads as "outside" and closes on the first tap.
 */
export function ModeMenu({
  modes,
  value,
  onChange,
  close,
  dense = true,
  inherit,
}: {
  modes: ModeConfig[];
  /** The EFFECTIVE mode — a pin, or the inherited answer when `inherit.active`. */
  value: string;
  onChange: (modeId: string) => void;
  close: () => void;
  dense?: boolean;
  /** The way back to inheriting project → app; see `SelectInherit`. */
  inherit?: SelectInherit;
}) {
  const readOnly = useReadOnly();
  const postures = posturesOf(modes);
  // With an inherit row, only a PIN wears the check; the inherited value is
  // marked on its own row so the menu never shows two.
  const pinned = (id: string) => id === value && !inherit?.active;
  const row = (o: { id: string; name: string; icon: ReactNode; hint?: string }) => (
    <MenuItem
      key={o.id}
      icon={o.icon}
      hint={o.hint}
      dense={dense}
      active={pinned(o.id)}
      onClick={() => {
        onChange(o.id);
        close();
      }}
    >
      <span className="flex items-center gap-2">
        {o.name}
        {pinned(o.id) && <Check className="size-3 text-accent" />}
      </span>
    </MenuItem>
  );
  return (
    <div className="flex flex-col">
      {inherit && (
        <>
          <MenuItem
            icon={<RotateCcw />}
            hint={inherit.hint}
            dense={dense}
            active={inherit.active}
            onClick={() => {
              inherit.onSelect();
              close();
            }}
          >
            <span className="flex items-center gap-2">
              {inherit.label}
              {inherit.active && <Check className="size-3 text-accent" />}
            </span>
          </MenuItem>
          <div className="my-1 h-px bg-line" />
        </>
      )}
      <div className="px-2 py-1 text-2xs uppercase tracking-wide text-faint">Mode</div>
      {PRIMARY_MODE_IDS.map((id) =>
        row({
          id,
          name: modes.find((m) => m.id === id)?.name ?? PRIMARY_MODE_LABEL[id]!,
          icon: MODE_ICONS[id],
          // The level behind the name: an install's "Auto" can be anything.
          hint: levelHint(modes, id),
        }),
      )}
      {postures.length > 0 && (
        <>
          <div className="my-1 h-px bg-line" />
          <div className="px-2 py-1 text-2xs uppercase tracking-wide text-faint">
            More modes
          </div>
          {postures.map(row)}
        </>
      )}
      <div className="my-1 h-px bg-line" />
      <MenuItem
        icon={<ShieldQuestion />}
        dense={dense}
        onClick={() => {
          close();
          openPermissions({ kind: "check", modeId: value, projectId: modes.find((m) => m.id === value)?.projectId });
        }}
      >
        What each mode allows…
      </MenuItem>
      {!readOnly && (
        <MenuItem
          icon={<Plus />}
          dense={dense}
          onClick={() => {
            close();
            openPermissions({ kind: "new" });
          }}
        >
          New mode…
        </MenuItem>
      )}
    </div>
  );
}

/**
 * The active mode's glyph. Exported so the composer's options menu can label its
 * "Mode & posture" row with the same icon the toolbar control wears — a menu row
 * that doesn't look like the button it stands in for is a menu row you have to
 * read twice.
 */
export function modeIcon(modes: ModeConfig[], modeId: string): ReactNode {
  if (PRIMARY_MODE_IDS.includes(modeId)) return MODE_ICONS[modeId] ?? <SlidersHorizontal />;
  return posturesOf(modes).find((p) => p.id === modeId)?.icon ?? <SlidersHorizontal />;
}

export interface ModeControlProps {
  modes: ModeConfig[];
  /** The chat's EFFECTIVE mode — a primary mode or a posture, they share the field. */
  value: string;
  onChange: (modeId: string) => void;
  /** The way back to inheriting project → app; see `SelectInherit`. */
  inherit?: SelectInherit;
  /**
   * How much room the toolbar has granted this control (see lib/composerFit):
   * `lg` icon + mode name + chevron, `md` icon + mode name, `sm` icon only with
   * the name in the tooltip. The toolbar never renders it at all below that.
   */
  size?: "lg" | "md" | "sm";
}

export function ModeControl({
  modes,
  value,
  onChange,
  size = "lg",
  inherit,
}: ModeControlProps) {
  // Touch gets the taller box and the roomier menu; `Tooltip` is hover/focus, so
  // at `sm` on a phone the tap-to-open menu is what tells you the current mode.
  const phone = useLayoutMode() === "sm";
  const iconOnly = size === "sm";

  const postures = posturesOf(modes);

  const isPosture = !PRIMARY_MODE_IDS.includes(value);
  const label = modeLabel(modes, value);
  // The source rides in the tooltip/aria when inherited, so an icon-only
  // control still says where its mode came from on hover.
  const tip = inherit?.active && inherit.hint ? `Mode — ${label} · ${inherit.hint}` : `Mode — ${label}`;
  const icon = isPosture
    ? (postures.find((p) => p.id === value)?.icon ?? <SlidersHorizontal />)
    : (MODE_ICONS[value] ?? <SlidersHorizontal />);

  return (
    <Popover
      align="start"
      width={phone ? 240 : 220}
      className="p-1"
      trigger={({ open, toggle }) => {
        const btn = (
          <button
            onClick={toggle}
            aria-expanded={open}
            aria-label={tip}
            className={cn(
              "inline-flex items-center gap-1.5 rounded-md border text-sm font-medium " +
                "transition-colors [&_svg]:size-3.5",
              phone ? "h-8" : "h-6",
              iconOnly ? "justify-center px-1.5" : "px-2",
              // The accent is the "you are off the rails" signal the standalone
              // posture button carried; losing it would make bypass look normal.
              isPosture
                ? "border-accent-line bg-accent-ghost text-accent-hi"
                : "border-line bg-panel-2 text-secondary hover:border-line-strong hover:text-primary",
              open && !isPosture && "border-line-strong text-primary",
            )}
          >
            {icon}
            {!iconOnly && (
              <>
                {/* Tighter at phone width, and tighter again at `md`, so a
                    renamed mode can't grow the row into the Send button. */}
                <span className={cn("truncate", size === "md" || phone ? "max-w-16" : "max-w-[84px]")}>
                  {label}
                </span>
                {size === "lg" && <ChevronsUpDown className="text-faint" />}
              </>
            )}
          </button>
        );
        // Hidden while open: the pointer is still on the trigger, and the bubble
        // sat on the menu's last row.
        return size === "lg" ? btn : <Tooltip label={tip} className={open ? "hidden" : undefined}>{btn}</Tooltip>;
      }}
    >
      {(close) => (
        <ModeMenu
          modes={modes}
          value={value}
          onChange={onChange}
          close={close}
          dense={!phone}
          inherit={inherit}
        />
      )}
    </Popover>
  );
}
