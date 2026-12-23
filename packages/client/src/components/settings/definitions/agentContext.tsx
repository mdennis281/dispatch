/**
 * Agent context — what every agent is handed before it reads the task.
 *
 * Separate from Sessions deliberately: that one is about the machine (how many
 * chats run at once, when a window compacts); this one is about the PROMPT.
 *
 * Everything here is priced in the UI because everything here is paid on every
 * turn forever. A blank field is always "the default", never zero — see
 * `numberField`.
 */
import { useEffect, useState } from "react";
import {
  DEFAULT_HOUSE_RULES_LIMIT,
  DEFAULT_MEMORY_CHAR_BUDGET,
  DEFAULT_MEMORY_FULL_LIMIT,
  DEFAULT_MEMORY_SURFACE_LIMIT,
  HOUSE_RULES_LIMIT_CEILING,
  MEMORY_CHAR_BUDGET_CEILING,
  MEMORY_FULL_LIMIT_CEILING,
  MEMORY_SURFACE_LIMIT_CEILING,
  type HouseRules,
} from "@dispatch/shared";
import { api, ApiError, type AppSettings } from "../../../lib/api.js";
import { HouseRulesEditor } from "../HouseRulesEditor.js";
import { useDraftField } from "../schema/context.js";
import { custom, group, number, type NumberSetting, type SectionSettings } from "../schema/types.js";

/** ~4 chars per token is close enough to make a budget legible as a cost. */
const approxTokens = (chars: number) => `≈${Math.round(chars / 4).toLocaleString()} tokens`;

type Memory = NonNullable<NonNullable<AppSettings["agentContext"]>["memory"]>;

function memoryNumber(
  key: keyof Memory,
  label: string,
  description: string,
  fallback: number,
  ceiling: number,
  note?: string,
): NumberSetting {
  return number({
    id: `agent-context.memory.${key}`,
    label,
    description,
    keywords: "memory surface recall per turn budget",
    useControl: () => {
      const field = useDraftField(
        (s) => s.agentContext?.memory?.[key] as number | undefined,
        (v, l) => ({
          agentContext: { ...l.agentContext, memory: { ...l.agentContext?.memory, [key]: v } },
        }),
      );
      if (!field) return null;
      return {
        ...field,
        placeholder: String(fallback),
        hint: `blank = ${fallback.toLocaleString()}, max ${ceiling.toLocaleString()}`,
        note,
      };
    },
  });
}

export function agentContextSettings(): SectionSettings {
  return {
    section: "agent-context",
    groups: [
      group("House rules", [
        // The only block that arrives unconditionally, ahead of every
        // instruction layer: memory surfaces when it matches and a skill loads
        // when relevant, so this is the one place a rule is guaranteed to land.
        custom({
          id: "agent-context.houseRules",
          label: "Global house rules",
          description: "Sent with every turn of every chat. Keep it to what agents get wrong without it.",
          keywords: "house rules prompt instructions always rules file",
          scope: "instant",
          Component: GlobalHouseRules,
        }),
        // Each of the two files (global + project) is capped separately, hence
        // ×2. A write over the cap is refused rather than truncated; a file
        // hand-edited past it is clipped at injection. The ceiling exists
        // because past it you want a skill that loads when relevant.
        number({
          id: "agent-context.houseRulesLimit",
          label: "House rules cap",
          description: "Characters per house-rules file. Longer writes are refused.",
          keywords: "house rules limit cap characters tokens",
          useControl: () => {
            const field = useDraftField(
              (s) => s.agentContext?.houseRulesLimit,
              (houseRulesLimit, l) => ({ agentContext: { ...l.agentContext, houseRulesLimit } }),
            );
            if (!field) return null;
            const limit = field.value ?? DEFAULT_HOUSE_RULES_LIMIT;
            return {
              ...field,
              placeholder: String(DEFAULT_HOUSE_RULES_LIMIT),
              hint: `blank = ${DEFAULT_HOUSE_RULES_LIMIT}, max ${HOUSE_RULES_LIMIT_CEILING.toLocaleString()}`,
              note: `Both files at the cap cost ${approxTokens(limit * 2)} per turn.`,
            };
          },
        }),
      ]),
      group(
        "Memory surfaced per turn",
        [
          memoryNumber(
            "surfaceLimit",
            "Memories per turn",
            "How many matching project memories each message surfaces.",
            DEFAULT_MEMORY_SURFACE_LIMIT,
            MEMORY_SURFACE_LIMIT_CEILING,
          ),
          memoryNumber(
            "fullLimit",
            "Of those, in full",
            "How many arrive with their whole body; the rest are a one-line pointer.",
            DEFAULT_MEMORY_FULL_LIMIT,
            MEMORY_FULL_LIMIT_CEILING,
          ),
          // Bodies are clipped to fit the budget, and one clipped too far is
          // demoted to a pointer — so raising the counts alone only buys more
          // one-liners. Defaults were calibrated against a 141-memory store.
          memoryNumber(
            "charBudget",
            "Char budget",
            "Characters of memory per turn, all surfaced memories combined.",
            DEFAULT_MEMORY_CHAR_BUDGET,
            MEMORY_CHAR_BUDGET_CEILING,
            "The budget is the real limit. Raising the counts without it only adds pointers.",
          ),
        ],
        "Project memories matched to each message: strong matches in full, the rest as a one-line pointer.",
      ),
    ],
  };
}

/**
 * The global house-rules file, fetched here rather than threaded through the
 * settings draft: it is a FILE with its own endpoint and its own cap error, not
 * a field of config.json, and folding it into the draft would make a routine
 * theme save able to rewrite it.
 */
function GlobalHouseRules() {
  const [rules, setRules] = useState<HouseRules | null>(null);
  const [loadError, setLoadError] = useState<string | null>(null);
  useEffect(() => {
    let live = true;
    api.houseRules
      .get()
      .then((r) => live && setRules(r))
      .catch((err) => live && setLoadError(err instanceof ApiError ? err.message : "Failed to load."));
    return () => {
      live = false;
    };
  }, []);
  if (loadError) return <p className="text-xs text-danger">{loadError}</p>;
  if (!rules) return <p className="text-xs text-faint">Loading…</p>;
  return (
    <HouseRulesEditor
      file={rules.global}
      // Shorter than the editor's own default: this pane is a column of
      // settings, and a 14-row box empty of text reads as the page rather than
      // as one field on it. It is still resizable.
      rows={8}
      onSaved={(saved) => setRules((r) => (r ? { ...r, global: saved } : r))}
    />
  );
}
