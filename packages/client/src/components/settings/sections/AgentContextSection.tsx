/**
 * Agent context — what every agent is handed before it reads the task.
 *
 * Split from the existing "Context" section deliberately, even though the names
 * sit next to each other in the rail. That one is about the machine (how many
 * chats run at once, when a window compacts); this one is about the PROMPT. They
 * were never the same question and merging them would have buried the house
 * rules under a token-limit form.
 *
 * Everything here is priced in the UI because everything here is paid on every
 * turn forever. A blank field is always "the default", never zero — see
 * `numberField`.
 */
import { numberField } from "../../../lib/format.js";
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
import { api, ApiError } from "../../../lib/api.js";
import { Field, TextInput } from "../../sidebar/Modal.js";
import { HouseRulesEditor } from "../HouseRulesEditor.js";
import type { AppPaneProps } from "./types.js";


/** ~4 chars per token is close enough to make a budget legible as a cost. */
function approxTokens(chars: number): string {
  return `≈${Math.round(chars / 4).toLocaleString()} tokens`;
}

export function AgentContextSection({ draft, patch }: AppPaneProps) {
  const ctx = draft.agentContext ?? {};
  const mem = ctx.memory ?? {};
  const patchMemory = (p: Partial<typeof mem>) =>
    patch({ agentContext: { ...ctx, memory: { ...mem, ...p } } });

  // The global house-rules file, fetched here rather than threaded through the
  // settings draft: it is a FILE with its own endpoint and its own cap error,
  // not a field of config.json, and folding it into the draft would make a
  // routine theme save able to rewrite it.
  const [rules, setRules] = useState<HouseRules | null>(null);
  const [loadError, setLoadError] = useState<string | null>(null);
  useEffect(() => {
    let live = true;
    api.houseRules
      .get()
      .then((r) => live && setRules(r))
      .catch(
        (err) => live && setLoadError(err instanceof ApiError ? err.message : "Failed to load."),
      );
    return () => {
      live = false;
    };
  }, []);

  const limit = ctx.houseRulesLimit ?? DEFAULT_HOUSE_RULES_LIMIT;

  return (
    <div className="space-y-3">
      <div className="space-y-2 border-b border-line-soft pb-4">
        <div className="text-xs font-medium text-secondary">House rules</div>
        {/* The only block that arrives unconditionally, ahead of every
            instruction layer: memory surfaces when it matches and a skill loads
            when relevant, so this is the one place a rule is guaranteed to land. */}
        <p className="text-xs leading-snug text-faint">
          Sent with every turn of every chat. Keep it to what agents get wrong without it.
        </p>
        {loadError ? (
          <p className="text-xs text-danger">{loadError}</p>
        ) : rules ? (
          <HouseRulesEditor
            file={rules.global}
            // Shorter than the editor's own default: this pane is a column of
            // settings, and a 14-row box empty of text reads as the page rather
            // than as one field on it. It is still resizable.
            rows={8}
            onSaved={(saved) => setRules((r) => (r ? { ...r, global: saved } : r))}
          />
        ) : (
          <p className="text-xs text-faint">Loading…</p>
        )}
      </div>

      <div className="space-y-2 border-b border-line-soft pb-4">
        {/* "Cap" rather than "House-rules cap": at this column width the longer
            label wrapped onto two lines beside its own hint. The heading above
            already says what it caps. */}
        <Field
          label="Cap"
          hint={`chars per file; blank = ${DEFAULT_HOUSE_RULES_LIMIT}, max ${HOUSE_RULES_LIMIT_CEILING.toLocaleString()}`}
          className="max-w-[14rem]"
        >
          <TextInput
            mono
            inputMode="numeric"
            value={ctx.houseRulesLimit != null ? String(ctx.houseRulesLimit) : ""}
            onChange={(e) => patch({ agentContext: { ...ctx, houseRulesLimit: numberField(e.target.value) } })}
            placeholder={String(DEFAULT_HOUSE_RULES_LIMIT)}
          />
        </Field>
        {/* Each of the two files (global + project) is capped separately, hence
            ×2. A write over the cap is refused rather than truncated; a file
            hand-edited past it is clipped at injection. The ceiling exists
            because past it you want a skill that loads when relevant. */}
        <p className="text-xs leading-snug text-faint">
          Both files at the cap cost {approxTokens(limit * 2)} per turn. Longer writes are refused.
        </p>
      </div>

      <div className="space-y-2">
        <div className="text-xs font-medium text-secondary">Memory surfaced per turn</div>
        <p className="text-xs leading-snug text-faint">
          Project memories matched to each message: strong matches in full, the rest as a
          one-line pointer.
        </p>
        <div className="grid gap-2 sm:grid-cols-2">
          <Field
            label="Memories per turn"
            hint={`blank = ${DEFAULT_MEMORY_SURFACE_LIMIT}, max ${MEMORY_SURFACE_LIMIT_CEILING}`}
          >
            <TextInput
              mono
              inputMode="numeric"
              value={mem.surfaceLimit != null ? String(mem.surfaceLimit) : ""}
              onChange={(e) => patchMemory({ surfaceLimit: numberField(e.target.value) })}
              placeholder={String(DEFAULT_MEMORY_SURFACE_LIMIT)}
            />
          </Field>
          <Field
            label="Of those, in full"
            hint={`blank = ${DEFAULT_MEMORY_FULL_LIMIT}, max ${MEMORY_FULL_LIMIT_CEILING}`}
          >
            <TextInput
              mono
              inputMode="numeric"
              value={mem.fullLimit != null ? String(mem.fullLimit) : ""}
              onChange={(e) => patchMemory({ fullLimit: numberField(e.target.value) })}
              placeholder={String(DEFAULT_MEMORY_FULL_LIMIT)}
            />
          </Field>
        </div>
        <Field
          label="Char budget"
          hint={`chars; blank = ${DEFAULT_MEMORY_CHAR_BUDGET}, max ${MEMORY_CHAR_BUDGET_CEILING.toLocaleString()}`}
          className="max-w-[12rem]"
        >
          <TextInput
            mono
            inputMode="numeric"
            value={mem.charBudget != null ? String(mem.charBudget) : ""}
            onChange={(e) => patchMemory({ charBudget: numberField(e.target.value) })}
            placeholder={String(DEFAULT_MEMORY_CHAR_BUDGET)}
          />
        </Field>
        {/* Bodies are clipped to fit the budget, and one clipped too far is
            demoted to a pointer — so raising the counts alone only buys more
            one-liners. Defaults were calibrated against a 141-memory store, where
            an on-topic turn's best match scores far above the noise; raise them
            for stores in the hundreds or with unusually long facts. */}
        <p className="text-xs leading-snug text-faint">
          The budget is the real limit. Raising the counts without it only adds pointers.
        </p>
      </div>
    </div>
  );
}
