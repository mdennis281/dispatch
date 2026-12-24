import {
  AudioLines,
  Bot,
  Cpu,
  Drama,
  Gauge,
  Mic,
  Paperclip,
  Settings2,
  Volume2,
} from "lucide-react";
import type { Chat, ModeConfig } from "@dispatch/shared";
import { cn } from "../../../../lib/cn.js";
import {
  hiddenCount,
  type ComposerVisibility,
  type RuntimeControlDef,
} from "../../../../lib/composerPrefs.js";
import { activeTtsEngine, useEngines } from "../../../../lib/engines.js";
import type { Dictation } from "../../../../lib/useDictation.js";
import { useSubscriptions } from "../../../../stores/subscriptions.js";
import { SlotErrorBoundary } from "../../../ErrorBoundary.js";
import { EffortGauge } from "../../../ui/EffortGauge.js";
import { MenuItem } from "../../../ui/Popover.js";
import { ContextHint, ContextPanelBody } from "../../ContextMeter.js";
import { ModeMenu, modeIcon, modeLabel } from "../../ModeControl.js";
import { PersonaRows, type PersonaPicker } from "../../PersonaControl.js";
import { ConfigBackRow } from "../ConfigBackRow.js";
import type { ChatConfig } from "../useChatConfig.js";
import { BrainRows } from "./BrainRows.js";
import { CustomizeRows } from "./CustomizeRows.js";
import { attachRows, effortRows } from "./rows.js";
import type { OptionsMenuState } from "./useOptionsMenu.js";
import { VoiceRows } from "./VoiceRows.js";

export interface OptionsMenuProps {
  chat: Chat;
  modes: ModeConfig[];
  config: ChatConfig;
  persona: PersonaPicker;
  dictation: Dictation;
  menu: OptionsMenuState;
  visible: ComposerVisibility;
  /** How many of the shown controls did not fit in the row. */
  evicted: number;
  runtimeControls: readonly RuntimeControlDef[];
  onUpload: () => void;
  onInsertPath: () => void;
}

/**
 * The options surface, at either density. Root is a plain list of EVERY
 * control — this menu is the one place that always has all of them, whichever
 * ones the row had room for — and each row drills into that control's own menu
 * in place. Both the desktop popover and the phone sheet render this same
 * function, so the two surfaces cannot drift apart.
 */
export function OptionsMenu({
  chat,
  modes,
  config,
  persona,
  dictation,
  menu: { moreView, setMoreView, brainProvider, setBrainProvider },
  visible,
  evicted,
  runtimeControls,
  onUpload,
  onInsertPath,
  close,
  dense,
}: OptionsMenuProps & { close: () => void; dense: boolean }) {
  const { model, modelLabelOf, modeId, modeInherit, setMode, effort, effortLabelOf, currentAgent } =
    config;
  // Voice: which engines exist, which are picked, and whether replies are
  // read aloud. All per browser (lib/engines), all surfaced here — never as a
  // row of their own in the box.
  const speakReplies = useEngines((s) => s.speakReplies);
  const setSpeakReplies = useEngines((s) => s.setSpeakReplies);
  const dictationEngines = useEngines((s) => s.dictation);
  const ttsEngines = useEngines((s) => s.tts);
  const ttsId = useEngines((s) => s.ttsId);
  const ttsLabel = activeTtsEngine({ tts: ttsEngines, ttsId }).label;
  const hidden = hiddenCount(visible);

  const CONFIG_TITLE: Record<string, string> = {
    attach: "Attach",
    mode: "Mode & posture",
    effort: "Effort",
    brain: "Model",
    persona: "Persona",
    context: "Context",
    customize: "Composer controls",
    voice: "Voice engines",
    ...Object.fromEntries(runtimeControls.map((c) => [c.id, c.label])),
  };

  const page = () => {
    if (moreView === "attach") return attachRows({ onUpload, onInsertPath, close, dense });
    if (moreView === "mode")
      return (
        <ModeMenu
          modes={modes}
          value={modeId}
          onChange={setMode}
          close={close}
          dense={dense}
          inherit={modeInherit}
        />
      );
    if (moreView === "effort") return effortRows({ config, close, dense });
    if (moreView === "brain")
      return (
        <div className="flex flex-col">
          <BrainRows
            config={config}
            drilled={brainProvider}
            onDrill={setBrainProvider}
            close={close}
            dense={dense}
          />
        </div>
      );
    if (moreView === "persona") return <PersonaRows picker={persona} close={close} dense={dense} />;
    if (moreView === "context")
      return <ContextPanelBody chatId={chat.id} model={model} close={close} />;
    if (moreView === "customize") return <CustomizeRows visible={visible} evicted={evicted} dense={dense} />;
    if (moreView === "voice") return <VoiceRows dense={dense} />;
    const runtime = runtimeControls.find((c) => c.id === moreView);
    if (runtime)
      return (
        <div className="flex flex-col">
          <SlotErrorBoundary pluginId={runtime.owner ?? runtime.id} slot={`${runtime.label} menu`} resetKey={chat.id}>
            {runtime.menu}
          </SlotErrorBoundary>
        </div>
      );
    return (
      <div className="flex flex-col">
        <MenuItem
          dense={dense}
          icon={<Paperclip />}
          hint="files / path"
          onClick={() => setMoreView("attach")}
        >
          Attach
        </MenuItem>
        {/* Dictate is an action, not a menu — it toggles from here directly.
            Press-and-hold only works on the toolbar's own button, which is why
            Dictate is the last control the row ever gives up. */}
        <MenuItem
          dense={dense}
          icon={<Mic />}
          disabled={!!dictation.unavailable}
          hint={
            dictation.unavailable ? "unavailable" : dictation.listening ? "listening" : "microphone"
          }
          onClick={() => {
            dictation.toggle();
            close();
          }}
        >
          {dictation.listening ? "Stop dictating" : "Dictate"}
        </MenuItem>
        <MenuItem
          dense={dense}
          icon={modeIcon(modes, modeId)}
          hint={modeLabel(modes, modeId)}
          onClick={() => setMoreView("mode")}
        >
          Mode &amp; posture
        </MenuItem>
        <MenuItem
          dense={dense}
          icon={<EffortGauge effort={effort} />}
          hint={effortLabelOf(effort)}
          onClick={() => setMoreView("effort")}
        >
          Effort
        </MenuItem>
        <MenuItem
          dense={dense}
          icon={currentAgent ? <Bot /> : <Cpu />}
          hint={currentAgent ? currentAgent.name : modelLabelOf(model)}
          onClick={() => {
            setBrainProvider(null);
            void useSubscriptions.getState().load();
            setMoreView("brain");
          }}
        >
          Model
        </MenuItem>
        <MenuItem
          dense={dense}
          icon={<Drama />}
          hint={persona.label ?? "off"}
          onClick={() => {
            void persona.refresh();
            setMoreView("persona");
          }}
        >
          Persona
        </MenuItem>
        <MenuItem
          dense={dense}
          icon={<Gauge />}
          hint={<ContextHint chatId={chat.id} model={model} />}
          onClick={() => setMoreView("context")}
        >
          Context
        </MenuItem>
        {/* Plugin controls: a root row each, exactly like the built-ins above,
            so an evicted one is still reachable here. A control with a `menu`
            drills in; one without runs its action and closes. */}
        {runtimeControls.map((c) => (
          <MenuItem
            key={c.id}
            dense={dense}
            icon={c.icon}
            hint={c.hint}
            onClick={() => {
              if (c.menu !== undefined) {
                setMoreView(c.id);
              } else {
                c.onSelect?.();
                close();
              }
            }}
          >
            {c.label}
          </MenuItem>
        ))}
        <div className="my-1 h-px bg-line" />
        {/* Read streamed replies aloud through the active TTS engine. A
            toggle row here rather than a toolbar control: it is a standing
            per-browser preference, not a per-turn choice, and the toolbar is
            for things that change per message. */}
        <MenuItem
          dense={dense}
          icon={<Volume2 className={cn(speakReplies && "text-accent")} />}
          hint={speakReplies ? ttsLabel : "off"}
          onClick={() => setSpeakReplies(!speakReplies)}
        >
          Speak replies
        </MenuItem>
        {/* Only once a plugin has registered an engine: with just the two
            built-ins there is nothing to choose between. */}
        {dictationEngines.length + ttsEngines.length > 2 && (
          <MenuItem
            dense={dense}
            icon={<AudioLines />}
            hint={`${dictationEngines.length + ttsEngines.length} engines`}
            onClick={() => setMoreView("voice")}
          >
            Voice engines…
          </MenuItem>
        )}
        <MenuItem
          dense={dense}
          icon={<Settings2 />}
          hint={hidden ? `${hidden} hidden` : "all shown"}
          onClick={() => setMoreView("customize")}
        >
          Composer controls…
        </MenuItem>
      </div>
    );
  };

  return (
    <>
      {moreView !== "root" && (
        <ConfigBackRow
          title={CONFIG_TITLE[moreView] ?? ""}
          dense={dense}
          onBack={() => setMoreView("root")}
        />
      )}
      {page()}
    </>
  );
}
