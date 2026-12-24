import { Bot, ChevronsUpDown, Cpu } from "lucide-react";
import type { SubscriptionStatus } from "@dispatch/shared";
import { cn } from "../../../../lib/cn.js";
import type { ControlSize } from "../../../../lib/composerPrefs.js";
import { useSubscriptions } from "../../../../stores/subscriptions.js";
import { Popover } from "../../../ui/Popover.js";
import { Tooltip } from "../../../ui/Tooltip.js";
import { BrainRows } from "../options/BrainRows.js";
import type { ChatConfig } from "../useChatConfig.js";

type Provider = SubscriptionStatus["provider"];

/**
 * The session "brain": a custom agent's name when one is picked (secondary state),
 * otherwise the active model label so it never misleadingly reads "No agent" while a
 * model is running.
 */
export function BrainControl({
  config,
  size,
  phone,
  drilled,
  onDrill,
}: {
  config: ChatConfig;
  size: ControlSize;
  phone: boolean;
  /** The provider whose accounts the menu is showing, if any. */
  drilled: Provider | null;
  onDrill: (provider: Provider | null) => void;
}) {
  const { currentAgent, model, modelLabelOf } = config;
  return (
    <Popover
      align="start"
      width={210}
      className="p-1"
      trigger={({ open, toggle }) => {
        const onClick = () => {
          if (!open) {
            onDrill(null);
            // Re-read on open: whether an account is logged in is a fact
            // about a directory, and it changes when someone runs a login.
            void useSubscriptions.getState().load();
          }
          toggle();
        };
        const btn = (
          <button
            onClick={onClick}
            aria-expanded={open}
            aria-label={currentAgent ? "Agent" : "Model"}
            className={cn(
              "inline-flex items-center gap-1.5 rounded-md border text-sm " +
                "font-medium transition-colors [&_svg]:size-3.5",
              phone ? "h-8" : "h-6",
              size === "sm" ? "justify-center px-1.5" : "px-2",
              // Violet, not amber: a custom agent is machine chrome, and
              // amber in this row means "live / yours" (see ui/Chip).
              currentAgent
                ? "border-accent-2-line bg-accent-2-ghost text-accent-2-hi hover:border-accent-2-line"
                : "border-line bg-panel-2 text-secondary hover:border-line-strong hover:text-primary",
              open && !currentAgent && "border-line-strong text-primary",
            )}
          >
            <span className={currentAgent ? "text-accent-2-hi" : "text-muted"}>
              {currentAgent ? <Bot /> : <Cpu />}
            </span>
            {size !== "sm" && (
              <>
                {/* A model id is long and an agent name can be longer, so
                    `md` gives the name half the room `lg` does rather than
                    dropping it — a truncated name still says which. */}
                <span
                  className={cn(
                    "truncate",
                    size === "md" ? "max-w-[68px]" : "max-w-[120px]",
                  )}
                >
                  {currentAgent ? currentAgent.name : modelLabelOf(model)}
                </span>
                {size === "lg" && <ChevronsUpDown className="ml-auto text-faint" />}
              </>
            )}
          </button>
        );
        return size === "lg" ? (
          btn
        ) : (
          <Tooltip
            label={
              currentAgent
                ? `Agent — ${currentAgent.name}`
                : `Model — ${modelLabelOf(model)}`
            }
          >
            {btn}
          </Tooltip>
        );
      }}
    >
      {(close) => (
        <div className="flex flex-col">
          <BrainRows
            config={config}
            drilled={drilled}
            onDrill={onDrill}
            close={close}
            dense={!phone}
          />
        </div>
      )}
    </Popover>
  );
}
