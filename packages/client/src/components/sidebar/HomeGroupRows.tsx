import { LayoutDashboard } from "lucide-react";
import type { ComponentProps } from "react";
import type { ChatBranch } from "../../stores/chats.js";
import { openPage, useView } from "../../stores/view.js";
import { SectionLabel } from "../ui/Panel.js";
import { ChatBranchRows } from "./ChatBranchRows.js";
import { NavButton } from "./NavButton.js";

/** Chats to go back to, under the ones that are doing something. */
const RECENT = 5;

/**
 * What is in the sidebar's Home group: the page, and the chats worth a glance. Those are
 * the sidebar's own rows, so one behaves here as it does under Chats.
 */
export function HomeGroupRows({
  branches,
  ...ctx
}: { branches: readonly ChatBranch[] } & Omit<ComponentProps<typeof ChatBranchRows>, "branch">) {
  const active = useView((s) => s.view === "project-home");
  const rest = branches.filter((b) => b.section === "idle" || b.section === "new");
  const runs = [
    { label: "Needs input", rows: branches.filter((b) => b.section === "attention") },
    { label: "Working", rows: branches.filter((b) => b.section === "working") },
    { label: "Recent", rows: rest.slice(0, RECENT) },
  ];
  return (
    <>
      {/* Opens and does not toggle: there is a chat under every other page, and under
          this one there is often none. */}
      <NavButton icon={LayoutDashboard} label="Overview" active={active} onClick={() => openPage("project-home")} />
      {runs.map(
        ({ label, rows }) =>
          rows.length > 0 && (
            <div key={label}>
              <SectionLabel className="px-2.5 pb-0.5 pt-2 !text-[0.6rem]">{label}</SectionLabel>
              {rows.map((branch) => (
                <ChatBranchRows key={branch.chat.id} branch={branch} {...ctx} />
              ))}
            </div>
          ),
      )}
    </>
  );
}
