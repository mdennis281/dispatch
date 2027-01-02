/** What is in Dispatch's own tree and no chat's, and which of it is a surprise. */
import type { MemoryKind, TrackedProcess } from "@dispatch/shared";
import { bytes } from "../../../lib/format.js";
import { Card } from "../chrome.js";
import { StopIcon, plural, stopProcesses } from "./stop.js";
import { clusters, formatCores, unownedKind, type UnownedKind } from "./usage-shape.js";

const KINDS: { kind: UnownedKind; title: string; about: string }[] = [
  { kind: "dispatch", title: "Dispatch itself", about: "The server and its helpers. The database runs inside the server." },
  {
    kind: "shared",
    title: "Shared by several chats",
    about: "One agent process serving more than one chat, as Codex does. Meant to have no single owner.",
  },
  { kind: "app", title: "Apps no chat started", about: "Started from the Apps panel or by a plugin." },
  {
    kind: "stray",
    title: "No owner found",
    about: "Started by Dispatch or something it runs, and nothing says which chat for. Some are helpers; one using CPU for long is probably a leftover.",
  },
];

export function UnassignedCard({
  procs,
  memory,
}: {
  procs: readonly TrackedProcess[];
  /** Memory in words, marked where it is an estimate. */
  memory: (n: number) => string;
}) {
  const cpu = procs.reduce((n, p) => n + (p.cpuPct ?? 0), 0);
  return (
    <Card
      title="Not part of any chat"
      note={`${plural(procs.length, "process")} · ${formatCores(cpu / 100)} cores now`}
    >
      <div className="divide-y divide-line-soft">
        {KINDS.map(({ kind, title, about }) => {
          const list = clusters(procs.filter((p) => unownedKind(p) === kind));
          if (!list.length) return null;
          return (
            <section key={kind} className="px-3 py-2">
              <h4 className="text-xs font-medium text-primary">{title}</h4>
              <p className="text-2xs text-faint">{about}</p>
              <ul className="mt-1.5">
                {list.map((c) => (
                  <li key={c.ids[0]} className="flex min-h-7 items-center gap-2 text-xs">
                    <span className="min-w-0 flex-1 truncate text-secondary">
                      {c.label ?? c.name}
                      <span className="text-faint">
                        {c.label && ` · ${c.name}`}
                        {c.ids.length > 1 && ` ×${c.ids.length}`}
                      </span>
                    </span>
                    <span className="w-20 shrink-0 text-right tabular-nums text-secondary">
                      {formatCores(c.cpuPct / 100)} cores
                    </span>
                    <span className="w-16 shrink-0 text-right tabular-nums text-muted">{memory(c.memBytes)}</span>
                    {/* Stopping the server or a shared agent from here would
                        take every chat on it down with no warning. */}
                    <span className="flex w-6 shrink-0 justify-end">
                      {kind === "stray" && (
                        <StopIcon tip={`Stop ${c.name}`} run={() => stopProcesses(c.ids)} />
                      )}
                    </span>
                  </li>
                ))}
              </ul>
            </section>
          );
        })}
      </div>
    </Card>
  );
}

/** Every figure here is already private memory; where that was an estimate, it says so. */
export const memoryText = (kind: MemoryKind) => (n: number) => `${kind === "resident" ? "≈" : ""}${bytes(n)}`;
