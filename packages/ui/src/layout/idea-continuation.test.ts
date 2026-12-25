import { expect, test } from "bun:test";
import { CoreClient, CoreHttpError } from "@fabdesk/client-core";
import { createUiStore, newChatDraftKey } from "../stores/ui";
import { continueIdeaBuild } from "@fabdesk/client-core";

function fixture(threadId: string | null, status: number, owner: string | null = "p") {
  const store = createUiStore({ getItem: () => null, setItem() {}, removeItem() {} });
  store.getState().setActiveProject("p");
  store.getState().setActiveThread(threadId);
  const sends: string[] = [];
  const client = new CoreClient({
    baseUrl: "http://localhost", token: "test",
    fetch: async (url, init) => {
      if (owner === null) return Response.json({ error: "not found" }, { status: 404 });
      if (init?.method !== "POST") return Response.json({ id: threadId, projectId: owner, archived: false });
      sends.push(String(url));
      return Response.json(status === 202 ? { runId: "r", messageId: "m" } : { error: "not found" }, { status });
    },
  });
  return { store, sends, run: () => continueIdeaBuild(client, store.getState, "p", threadId, "Build it") };
}

test("a 404 on send opens a project draft without retrying or overwriting existing text", async () => {
  const { store, sends, run } = fixture("gone", 404);
  const key = newChatDraftKey("p");
  store.getState().setDraft(key, "My notes");
  await expect(run()).resolves.toBe("drafted");
  expect(sends).toEqual(["http://localhost/threads/gone/messages"]);
  expect(store.getState().activeThreadId).toBeNull();
  expect(store.getState().drafts[key]).toBe("My notes\n\nBuild it");
  expect(store.getState().drafts.gone).toBeUndefined();
});

test("missing and unrelated chats never receive a build", async () => {
  for (const [id, owner] of [[null, "p"], ["deleted", null], ["other", "another-project"]] as const) {
    const { store, sends, run } = fixture(id, 202, owner);
    await expect(run()).resolves.toBe("drafted");
    expect(sends).toHaveLength(0);
    expect(store.getState().drafts[newChatDraftKey("p")]).toBe("Build it");
  }
});

test("a live chat receives one build and a transient failure keeps its own draft", async () => {
  const live = fixture("chat", 202);
  await expect(live.run()).resolves.toBe("sent");
  expect(live.sends).toHaveLength(1);
  expect(live.store.getState().drafts.chat).toBeUndefined();
  const busy = fixture("chat", 412);
  await expect(busy.run()).rejects.toBeInstanceOf(CoreHttpError);
  expect(busy.store.getState().activeThreadId).toBe("chat");
  expect(busy.store.getState().drafts.chat).toBe("Build it");
});
