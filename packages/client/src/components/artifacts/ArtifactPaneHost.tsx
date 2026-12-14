import { useEffect } from "react";
import { useArtifactView } from "../../stores/artifacts.js";
import { RegionErrorBoundary } from "../ErrorBoundary.js";
import { SidePaneSlot } from "../layout/SidePane.js";
import { ArtifactPane } from "./ArtifactPane.js";

/**
 * Where the artifact pane sits: the side slot it shares with the browser
 * preview (see {@link SidePaneSlot} for the placement rules).
 *
 * Only ever shows an artifact of the chat on screen: switching chats with a
 * pane open closes it rather than leaving one chat's page beside another's
 * conversation.
 */
export function ArtifactPaneHost({ chatId }: { chatId: string }) {
  const open = useArtifactView((s) => s.open);
  const expanded = useArtifactView((s) => s.expanded);
  const close = useArtifactView((s) => s.close);

  useEffect(() => {
    if (open && open.chatId !== chatId) close();
  }, [open, chatId, close]);

  if (!open || open.chatId !== chatId) return null;

  return (
    <SidePaneSlot label="Artifact" expanded={expanded} onClose={close}>
      {/* Its own boundary: an artifact is arbitrary content from an agent, and
          a renderer that chokes on it must cost the pane, not the chat. */}
      <RegionErrorBoundary scope="artifact" resetKey={`${open.id}:${open.version ?? "latest"}`}>
        <ArtifactPane open={open} />
      </RegionErrorBoundary>
    </SidePaneSlot>
  );
}
