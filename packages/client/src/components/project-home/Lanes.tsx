/** Who was working, and when: a strip per chat, brighter where it did more. */
import type { Lane, Span } from "./shape.js";
import { openChat } from "../../stores/navigation.js";
import { isChatWorking } from "@dispatch/shared";
import { RowButton } from "../ui/RowButton.js";
import { StatusDot } from "../ui/StatusDot.js";
import { TitleLine } from "../ui/TitleText.js";
import { count } from "../metrics/chrome.js";

/** How old an answer may be and still end at "now". It is not polled, so a page left open outlives it. */
const RECENT_MS = 15 * 60_000;

export function Lanes({ lanes, span, now }: { lanes: readonly Lane[]; span: Span; now: number }) {
  const label = (ts: number) =>
    new Date(ts).toLocaleString(undefined, span.to - span.from > 86_400_000 ? { month: "short", day: "numeric" } : { hour: "numeric", minute: "2-digit" });
  return (
    <div className="pb-2 pt-1">
      {lanes.map(({ branch, cells, total }) => {
        const working = [branch.chat, ...branch.descendants].some((c) => isChatWorking(c.status));
        return (
          <RowButton
            key={branch.chat.id}
            onClick={() => openChat(branch.chat.id)}
            title={`${count(total)} recorded steps in this window`}
            className="flex h-7 w-full items-center gap-2.5 px-3 hover:bg-hover pointer-coarse:h-9"
          >
            <span className="flex w-[42%] shrink-0 items-center gap-1.5 text-xs text-secondary">
              {working && <StatusDot tone="working" pulse size={5} />}
              <span className="min-w-0 truncate"><TitleLine title={branch.chat.title || "Untitled chat"} /></span>
              {working && <span className="sr-only">, working</span>}
            </span>
            <svg aria-hidden viewBox={`0 0 ${cells.length} 1`} preserveAspectRatio="none" className="h-3 min-w-0 flex-1 rounded-xs bg-inset">
              {cells.map((v, i) => v > 0 && (
                // The root, or one busy hour leaves every other one invisible.
                <rect key={i} x={i + 0.06} width={0.88} height={1} fill="var(--p-chart-1)" opacity={0.22 + 0.78 * Math.sqrt(v)} />
              ))}
            </svg>
          </RowButton>
        );
      })}
      <div aria-hidden className="flex px-3 pt-0.5 text-2xs text-faint">
        <span className="w-[42%] shrink-0" />
        <span className="ml-2.5">{label(span.from)}</span>
        <span className="ml-auto">{now - span.to < RECENT_MS ? "now" : label(span.to)}</span>
      </div>
    </div>
  );
}
