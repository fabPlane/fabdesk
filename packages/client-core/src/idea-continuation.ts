import { CoreHttpError, type CoreClient } from "./CoreClient";
import { newChatDraftKey } from "./sketch-drafts";

interface DraftState {
  activeProjectId: string | null;
  activeThreadId: string | null;
  drafts: Record<string, string>;
  setDraft(key: string, text: string): void;
  startNewChatInProject(projectId: string): void;
}

/** Never retry a build automatically or send it into a different conversation. */
export async function continueIdeaBuild(
  client: Pick<CoreClient, "getThread" | "sendMessage">,
  getUi: () => DraftState,
  projectId: string,
  threadId: string | null,
  requested: string,
) {
  if (threadId) {
    try {
      const thread = await client.getThread(threadId);
      if (thread.projectId === projectId && !thread.archived) {
        await client.sendMessage(threadId, { content: requested, attachments: [] });
        return "sent";
      }
    } catch (error) {
      // The chat can disappear even between the lookup and the send.
      if (!(error instanceof CoreHttpError && error.status === 404)) {
        appendRequest(getUi(), threadId, requested);
        throw error;
      }
    }
  }

  const ui = getUi();
  appendRequest(ui, newChatDraftKey(projectId), requested);
  if (ui.activeProjectId === projectId && ui.activeThreadId === threadId) {
    ui.startNewChatInProject(projectId);
  }
  return "drafted";
}

function appendRequest(ui: DraftState, key: string, requested: string) {
  const existing = ui.drafts[key] ?? "";
  ui.setDraft(key, existing.trim() ? `${existing}\n\n${requested}` : requested);
}
