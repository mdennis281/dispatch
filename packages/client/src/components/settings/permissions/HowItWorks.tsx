/** The order a tool call is decided in, in the reader's terms. */
import type { ReactNode } from "react";

const STEPS: { title: string; body: ReactNode }[] = [
  {
    title: "Can this mode use it?",
    body: "Every chat runs in a mode, the one you pick beside its message box. The mode controls which tools and MCP servers an agent can use at all: everything, all but what you turn off, or only what you turn on. What is off stays off, whatever else is set. The one exception is Codex, where a single tool that is off can start before it is stopped. A whole server that is off is never connected.",
  },
  {
    title: "Does it have to ask you first?",
    body: "The mode decides this too, with its permission level. Some levels ask about most things, some never ask, and one refuses instead of asking.",
  },
  {
    title: "Have you already said yes?",
    body: "If it would ask, the never-ask lists are checked. There is one for every chat, and a mode can add its own. A tool on either just runs.",
  },
];

export function HowItWorks() {
  return (
    <div className="space-y-2">
      <ol className="space-y-2">
        {STEPS.map((s, i) => (
          <li key={s.title} className="flex gap-2.5">
            <span aria-hidden className="mt-px flex size-5 shrink-0 items-center justify-center rounded-full border border-line bg-panel-2 text-2xs font-semibold text-secondary">
              {i + 1}
            </span>
            <p className="min-w-0 text-xs leading-relaxed text-muted">
              <span className="font-medium text-primary">{s.title}</span> {s.body}
            </p>
          </li>
        ))}
      </ol>
      <p className="text-xs leading-relaxed text-muted">
        Otherwise you get a card in the chat. “Always allow” on that card adds the tool to the list for every chat.
      </p>
    </div>
  );
}
