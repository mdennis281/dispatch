import { AppWindow } from "lucide-react";
import {
  bringBackArtifact,
  focusArtifactWindow,
  openArtifactWindow,
} from "../../lib/artifactWindow.js";
import { artifactKey, useArtifactView, type OpenArtifact } from "../../stores/artifacts.js";
import { useNotices } from "../../stores/notices.js";
import { Button } from "../ui/Button.js";
import { SidePaneHeader } from "../layout/SidePane.js";
import { ArtifactBody, ArtifactControls } from "./ArtifactViewer.js";
import { artifactIcon } from "./artifactIcon.js";
import { useArtifactDoc } from "./useArtifactDoc.js";

/**
 * The artifact pane: one artifact, one version at a time, previewed or as
 * source. Placement (beside the transcript at `lg`, over it below) is the
 * host's job — see {@link ArtifactPaneHost}.
 *
 * While the artifact is popped out into its own window this shows a
 * placeholder INSTEAD of a live view — it does not mount `useArtifactDoc` at
 * all, because a second live view would fight the window over the artifact's
 * persisted localStorage (see lib/artifactWindow).
 */
export function ArtifactPane({ open }: { open: OpenArtifact }) {
  const popped = useArtifactView((s) => s.popped[artifactKey(open.chatId, open.id)]);
  return popped ? <PoppedOut open={open} title={popped.title} /> : <LivePane open={open} />;
}

function LivePane({ open }: { open: OpenArtifact }) {
  const { chatId, id, version: pinned } = open;
  const expanded = useArtifactView((s) => s.expanded);
  const setExpanded = useArtifactView((s) => s.setExpanded);
  const openArtifact = useArtifactView((s) => s.openArtifact);
  const close = useArtifactView((s) => s.close);
  const doc = useArtifactDoc(chatId, id, pinned);
  const Icon = artifactIcon(doc.type ?? "html");

  const popOut = () => {
    if (!openArtifactWindow({ chatId, id, version: pinned }, doc.data?.meta.title)) {
      useNotices.getState().push({
        level: "error",
        text: "The browser blocked the new window — allow pop-ups for this site and try again.",
      });
    }
  };

  return (
    <div className="flex h-full min-h-0 flex-col bg-surface">
      <SidePaneHeader
        icon={<Icon />}
        title={doc.data?.meta.title ?? "Artifact"}
        onPopOut={popOut}
        expanded={expanded}
        onToggleExpand={() => setExpanded(!expanded)}
        onClose={close}
      >
        <ArtifactControls doc={doc} onPickVersion={(v) => openArtifact(chatId, id, v)} />
      </SidePaneHeader>
      <ArtifactBody doc={doc} />
    </div>
  );
}

function PoppedOut({ open, title }: { open: OpenArtifact; title: string | undefined }) {
  const close = useArtifactView((s) => s.close);
  return (
    <div className="flex h-full min-h-0 flex-col bg-surface">
      <SidePaneHeader icon={<AppWindow />} iconTone="muted" title={title ?? "Artifact"} onClose={close} />
      <div className="flex min-h-0 flex-1 flex-col items-center justify-center gap-3 p-6 text-center">
        <span className="flex size-12 items-center justify-center rounded-lg border border-line bg-panel-2 text-accent-hi [&_svg]:size-6">
          <AppWindow />
        </span>
        <div>
          <p className="text-sm font-semibold text-primary">Open in a separate window</p>
          <p className="mt-1 max-w-xs text-xs text-muted">
            {title ? <>&ldquo;{title}&rdquo; is</> : "This artifact is"} running in its own window. It
            shows here again when that window closes.
          </p>
        </div>
        <div className="flex gap-2">
          <Button size="sm" variant="primary" onClick={() => focusArtifactWindow(open.chatId, open.id)}>
            Focus window
          </Button>
          <Button size="sm" onClick={() => bringBackArtifact(open.chatId, open.id)}>
            Bring back
          </Button>
        </div>
      </div>
    </div>
  );
}
