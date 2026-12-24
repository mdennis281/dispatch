import type { RefObject } from "react";
import { Paperclip } from "lucide-react";
import type { ComposerSizes } from "../../../../lib/composerFit.js";
import { PluginSlot } from "../../../../plugins/PluginSlot.js";
import { EffortChip } from "../../../agents/runVisuals.js";
import { EffortGauge } from "../../../ui/EffortGauge.js";
import { IconButton } from "../../../ui/IconButton.js";
import { Popover } from "../../../ui/Popover.js";
import { Select } from "../../../ui/Select.js";
import { ContextMeter } from "../../ContextMeter.js";
import { ModeControl } from "../../ModeControl.js";
import type { OptionsMenuProps } from "../options/OptionsMenu.js";
import { attachRows } from "../options/rows.js";
import { BrainControl } from "./BrainControl.js";
import { DictateButton } from "./DictateButton.js";
import { OptionsButton } from "./OptionsButton.js";
import { PersonaButton } from "./PersonaButton.js";
import { SendControls, type SendControlsProps } from "./SendControls.js";

/**
 * The composer's control row, each control at the size `useToolbarFit` gave it.
 *
 * `flex-nowrap` and non-shrinking children, so an over-wide full layout genuinely
 * overflows (which the fit loop detects and collapses to icons); `overflow-hidden`
 * guarantees it never spills past the rounded border even during the brief debounce
 * window.
 */
export function ComposerToolbar({
  toolbarRef,
  fileInputRef,
  sizes,
  options,
  send,
  addFiles,
}: {
  /** The row, for `useToolbarFit` to measure. */
  toolbarRef: RefObject<HTMLDivElement>;
  /** The hidden file input. The phone's sheet opens it too, from outside this row. */
  fileInputRef: RefObject<HTMLInputElement>;
  sizes: ComposerSizes;
  options: OptionsMenuProps;
  send: SendControlsProps;
  addFiles: (files: File[]) => void;
}) {
  const { chat, modes, config, persona, dictation, menu, runtimeControls, onUpload, onInsertPath } =
    options;
  const {
    model,
    effort,
    effectiveEffort,
    effortOptions,
    effortInherit,
    setEffort,
    modeId,
    modeInherit,
    setMode,
  } = config;
  const { phone } = send;
  return (
    <div
      ref={toolbarRef}
      className="flex flex-nowrap items-center gap-1.5 overflow-hidden border-t border-line-soft px-2 py-2 [&>*]:shrink-0"
    >
      <input
        ref={fileInputRef}
        type="file"
        multiple
        className="hidden"
        onChange={(e) => {
          const picked = Array.from(e.target.files ?? []);
          if (picked.length) addFiles(picked);
          e.target.value = "";
        }}
      />
      {/* Attach: an image (uploaded, sent with the message) or a file PATH
          (inserted as text). They're split because the OS dialog can only
          ever return an image's CONTENT — never a path — so a path has to
          come from the server-backed picker instead.

          Icon-only at every width: there is no value to display, so a
          labelled form would just be a wider paperclip. */}
      {sizes.attach !== "off" && (
      <Popover
        align="start"
        width={210}
        className="p-1"
        trigger={({ open, toggle }) => (
          <IconButton size={phone ? "md" : "sm"} tip="Attach" active={open} onClick={toggle}>
            <Paperclip />
          </IconButton>
        )}
      >
        {(close) =>
          attachRows({ onUpload, onInsertPath, close, dense: !phone })
        }
      </Popover>
      )}

      {sizes.dictate !== "off" && <DictateButton dictation={dictation} phone={phone} />}

      {/* Mode AND posture — one control over one field (see ModeControl). */}
      {sizes.mode !== "off" && (
        <ModeControl
          modes={modes}
          value={modeId}
          onChange={setMode}
          size={sizes.mode as "lg" | "md" | "sm"}
          inherit={modeInherit}
        />
      )}

      {sizes.effort !== "off" && (
        <>
          <Select
            options={effortOptions}
            value={effort}
            onChange={setEffort}
            inherit={effortInherit}
            leftIcon={<EffortGauge effort={effort} />}
            label="effort"
            width={196}
            size={sizes.effort as "lg" | "md" | "sm"}
            touch={phone}
          />

          {/* Only shown when the level that RAN differs from the one picked — an
              agent pinning its own, or a model silently downgrading it. Silent
              otherwise, so the row stays quiet in the normal case. Dropped
              once effort itself is down to an icon: it is a disclosure, and a
              row this cramped has no width to spend on one. */}
          {sizes.effort === "lg" && effectiveEffort && effectiveEffort !== effort && (
            <EffortChip effort={effectiveEffort} label="running at" />
          )}
        </>
      )}

      {sizes.brain !== "off" && (
        <BrainControl
          config={config}
          size={sizes.brain}
          phone={phone}
          drilled={menu.brainProvider}
          onDrill={menu.setBrainProvider}
        />
      )}

      {sizes.persona !== "off" && (
        <PersonaButton persona={persona} size={sizes.persona} phone={phone} />
      )}

      {/* Plugin controls, after the built-ins and before the options menu.
          Each is an icon the ladder sized like any other (`sm` or `off`);
          what the icon IS is the plugin's `render`. */}
      {runtimeControls.map(
        (c) =>
          sizes[c.id] !== "off" && (
            <PluginSlot
              key={c.id}
              pluginId={c.owner ?? c.id}
              slot={`${c.label} control`}
              resetKey={chat.id}
              render={c.render}
              args={["sm"]}
            />
          ),
      )}

      <div className="ml-auto flex items-center gap-2">
        <OptionsButton options={options} phone={phone} />
        {sizes.context !== "off" && (
          <ContextMeter
            chatId={chat.id}
            model={model}
            size={sizes.context as "md" | "sm"}
            touch={phone}
          />
        )}
        <SendControls {...send} />
      </div>
    </div>
  );
}
