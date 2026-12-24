import { ArrowUp, Square } from "lucide-react";
import { actions } from "../../../../lib/actions.js";
import { cn } from "../../../../lib/cn.js";
import { SEND_MODE_LABEL, sendModeKeyHint, type SendMode } from "../../../../lib/sendMode.js";
import type { useKeybindMap } from "../../../../stores/keybinds.js";
import { Button } from "../../../ui/Button.js";
import { SEND_MODE_ICON, SendModeMenu } from "../../SendModeMenu.js";

export interface SendControlsProps {
  chatId: string;
  running: boolean;
  phone: boolean;
  /** There is something to send and nothing in its way. */
  canSend: boolean;
  submit: (mode?: SendMode) => void;
  appSendMode: SendMode;
  pinSendMode: (mode: SendMode) => void;
  keybinds: ReturnType<typeof useKeybindMap>;
}

/** Send, and while a turn runs, Stop and the choice of what Send does to it. */
export function SendControls({
  chatId,
  running,
  phone,
  canSend,
  submit,
  appSendMode,
  pinSendMode,
  keybinds,
}: SendControlsProps) {
  return (
    <>
      {/* Stop the live turn — interrupts the running query server-side.
          Shown only mid-run, right beside Send so it's where the eye is. */}
      {running && (
        <Button
          type="button"
          variant="danger"
          size="md"
          circle={phone}
          leftIcon={<Square />}
          onClick={() => actions.interrupt(chatId)}
          title="Stop the current turn"
          aria-label={phone ? "Stop the current turn" : undefined}
        >
          {phone ? null : "Stop"}
        </Button>
      )}
      {/* Gate by look, not the native `disabled` attribute: a disabled
          button swallows the click that lands in the same frame as the last
          keystroke (React commits `canSend` a tick later), which is why
          clicking Send used to no-op while ⌘↵ — which bypasses the button —
          worked. `submit` reads the live editor text and self-guards, so the
          click now always takes the exact same path as the shortcut. */}
      {/* Mid-turn the button is no longer just "Send": it names which of
          the three things it will do, because the default is settable and a
          button that said Send while quietly interrupting would be a trap.
          Idle it goes back to Send — none of the modes mean anything to a
          chat with no turn to act on. */}
      <Button
        type="button"
        variant="primary"
        size="md"
        // The bug this whole layout exists for: at 390px the labelled
        // button was the last thing in an `overflow-hidden` row, so "Send"
        // as a word was clipped off the right edge and the primary action
        // was unreachable on every phone.
        circle={phone}
        rightIcon={running ? SEND_MODE_ICON[appSendMode] : <ArrowUp />}
        onClick={() => submit()}
        aria-disabled={!canSend}
        title={
          running
            ? [SEND_MODE_LABEL[appSendMode], sendModeKeyHint(appSendMode, undefined, keybinds)]
                .filter(Boolean)
                .join(" — ")
            : undefined
        }
        aria-label={phone ? (running ? SEND_MODE_LABEL[appSendMode] : "Send") : undefined}
        className={cn(!canSend && "opacity-45")}
      >
        {phone ? null : running ? SEND_MODE_LABEL[appSendMode] : "Send"}
      </Button>
      {running && (
        <SendModeMenu
          appDefault={appSendMode}
          onSend={submit}
          onPinDefault={pinSendMode}
          phone={phone}
        />
      )}
    </>
  );
}
