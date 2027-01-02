/**
 * One pull request, over whatever you were doing.
 *
 * The chat header's PR rows opened the Workspace page's PR list, which was fair
 * while that was a dialog listing this chat's PRs. As a page (#811) it replaced the
 * transcript with every PR in the project and said nothing about the one clicked.
 * The body is the transcript cards' own panel, so the two cannot tell different stories.
 */
import { ExternalLink, GitPullRequest } from "lucide-react";
import type { PRRef } from "@dispatch/shared";
import { Modal } from "../sidebar/Modal.js";
import { PrStatePanel } from "../chat/rows/PrStateView.js";
import { useChats } from "../../stores/chats.js";
import { useFoundPr, usePrChecks } from "../../stores/prs.js";
import { LoadNote } from "./LoadNote.js";

/** Mount it to open it: asking for the PR's row starts with the mount. */
export function PrDetailModal({ pr, chatId, onClose }: { pr: PRRef; chatId: string; onClose: () => void }) {
  const projectId = useChats((s) => s.byId[chatId]?.projectId);
  const { record, waiting } = useFoundPr(pr, chatId, projectId);
  const checksLoad = usePrChecks(record, true);
  const repo = record?.repo ?? pr.repo;
  const url = record?.url ?? pr.url;

  return (
    <Modal
      open
      onClose={onClose}
      width={640}
      icon={<GitPullRequest />}
      title={`Pull request #${pr.number}`}
      description={repo}
      footer={
        url && url !== "#" ? (
          <a
            href={url}
            target="_blank"
            rel="noopener noreferrer"
            className="flex items-center gap-1.5 text-xs text-secondary transition-colors hover:text-primary"
          >
            Open on GitHub <ExternalLink className="size-3" />
          </a>
        ) : undefined
      }
    >
      {record ? (
        <PrStatePanel pr={record} reviewAgent={record.reviewAgent} live checksLoad={checksLoad} />
      ) : waiting ? (
        <LoadNote load={waiting} loading="Loading this PR's state…" failed="Couldn't load this PR's state." />
      ) : (
        <div className="flex flex-col gap-1">
          <p className="text-sm text-primary">{pr.title || pr.branch}</p>
          <p className="text-xs text-muted">Dispatch isn't tracking this PR, so its checks and reviews aren't here.</p>
        </div>
      )}
    </Modal>
  );
}
