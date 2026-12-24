import { Check } from "lucide-react";
import { useEngines } from "../../../../lib/engines.js";
import { MenuItem } from "../../../ui/Popover.js";

/**
 * Which dictation and TTS engine this browser uses — the built-in plus
 * whatever plugins registered (lib/engines). One list each, radio-style; an
 * engine that says it cannot run here is listed disabled with the reason as
 * its hint, so "why is Whisper greyed out" answers itself.
 */
export function VoiceRows({ dense }: { dense: boolean }) {
  const dictationEngines = useEngines((s) => s.dictation);
  const ttsEngines = useEngines((s) => s.tts);
  const dictationId = useEngines((s) => s.dictationId);
  const ttsId = useEngines((s) => s.ttsId);
  const selectDictation = useEngines((s) => s.selectDictation);
  const selectTts = useEngines((s) => s.selectTts);
  return (
    <div className="flex flex-col">
      <div className="px-2 py-1 text-2xs uppercase tracking-wide text-faint">Dictation</div>
      {dictationEngines.map((d) => {
        const why = d.unavailable?.() ?? null;
        return (
          <MenuItem
            key={d.id}
            dense={dense}
            icon={d.id === dictationId ? <Check className="text-accent" /> : <span className="size-3" />}
            hint={why ?? undefined}
            disabled={!!why}
            onClick={() => selectDictation(d.id)}
          >
            {d.label}
          </MenuItem>
        );
      })}
      <div className="my-1 h-px bg-line" />
      <div className="px-2 py-1 text-2xs uppercase tracking-wide text-faint">Speech</div>
      {ttsEngines.map((d) => {
        const why = d.unavailable?.() ?? null;
        return (
          <MenuItem
            key={d.id}
            dense={dense}
            icon={d.id === ttsId ? <Check className="text-accent" /> : <span className="size-3" />}
            hint={why ?? undefined}
            disabled={!!why}
            onClick={() => selectTts(d.id)}
          >
            {d.label}
          </MenuItem>
        );
      })}
    </div>
  );
}
