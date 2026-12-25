import { expect, test } from "bun:test";
import { actionErrors, type ActionFailure } from "./action-errors";
import { CoreClient, CoreHttpError } from "./CoreClient";

test("handled failures send fixed labels, suppress polling noise and preserve results", async () => {
  const failures: ActionFailure[] = [];
  const client = new CoreClient({
    token: "private", baseUrl: "http://localhost",
    onActionFailure: event => failures.push(event),
    fetch: async url => {
      if (url.endsWith("/tools/route_run")) return Response.json({ jobId: "private" });
      if (url.endsWith("/jobs/private")) return Response.json({ status: "failed", error: "private" });
      if (url.endsWith("/tools/render_glb")) return Response.json({ ok: false, text: "private" });
      return Response.json({ code: "invalid_args", message: "private" }, { status: 400 });
    },
  });
  await expect(client.listProjects()).rejects.toBeInstanceOf(CoreHttpError);
  await expect(client.sendMessage("private", { content: "private" })).rejects.toBeInstanceOf(CoreHttpError);
  await client.callTool("route_run", {});
  await client.getJob("private");
  await client.getJob("private");
  expect<unknown>(await client.callTool("render_glb", {})).toEqual({ ok: false, text: "private" });
  expect(failures).toEqual([
    { action: "chat_send", reason: "http_400_invalid_args", repeat: false },
    { action: "route", reason: "job_failed", repeat: false },
    { action: "render_3d", reason: "tool_failed", repeat: false },
  ]);
});

test("bounded repeats and unknown codes, no cancellations or unsupported routes", () => {
  const failures: ActionFailure[] = [];
  let now = 0;
  const observe = actionErrors(event => failures.push(event), () => now);
  observe("/tools/private", "POST", null, 400);
  observe("/projects", "POST", null, 400, "cancelled");
  for (now of [0, 100, 200, 60_000]) observe("/projects?private", "POST", null, 409, "private");
  expect(failures.map(f => f.repeat)).toEqual([false, true, false]);
  expect(JSON.stringify(failures)).not.toContain("private");
});

test("aborts are silent and broken observers cannot replace errors", async () => {
  let calls = 0;
  const client = new CoreClient({
    token: "", baseUrl: "",
    onActionFailure: () => { calls++; throw Error("observer"); },
    fetch: async url => { if (url === "/projects") throw new DOMException("", "AbortError"); throw Error("offline"); },
  });
  await expect(client.createProject("test")).rejects.toMatchObject({ name: "AbortError" });
  expect(calls).toBe(0);
  await expect(client.login()).rejects.toMatchObject({ rawMessage: "offline" });
  expect(calls).toBe(1);
});

test("a saved opt-out silences both pending and subsequent desktop requests", async () => {
  const failures: ActionFailure[] = [];
  let disabled = 0;
  let finish!: (response: Response) => void;
  const pending = new Promise<Response>(resolve => { finish = resolve; });
  const client = new CoreClient({
    token: "", baseUrl: "",
    onActionFailure: event => failures.push(event),
    onErrorReportingDisabled: () => { disabled++; },
    fetch: async url => url === "/settings" ? Response.json({ errorReporting: false }) : pending,
  });
  const active = client.createProject("test");
  await client.patchSettings({ errorReporting: false });
  finish(new Response("failure", { status: 400 }));
  await expect(active).rejects.toBeInstanceOf(CoreHttpError);
  await expect(client.login()).rejects.toBeInstanceOf(CoreHttpError);
  expect(disabled).toBe(1);
  expect(failures).toEqual([]);
});

test("explicit tool errors are reported even when the job completed", () => {
  const failures: ActionFailure[] = [];
  const observe = actionErrors(event => failures.push(event));
  const result = { isError: true, text: "private" };
  observe("/tools/route_run", "POST", { jobId: "private" });
  observe("/jobs/private", "GET", { status: "done", result });
  observe("/jobs/private", "GET", { status: "done", result });
  observe("/tools/render_glb", "POST", { result });
  observe("/tools/pcb_place", "POST", result);
  observe("/tools/circuit_build", "POST", { result: { isError: false } });
  expect(failures).toEqual([
    { action: "route", reason: "job_failed", repeat: false },
    { action: "render_3d", reason: "tool_failed", repeat: false },
    { action: "placement", reason: "tool_failed", repeat: false },
  ]);
});

test("speech transcription failures omit audio, filenames and error text", async () => {
  const failures: ActionFailure[] = [];
  const client = new CoreClient({
    baseUrl: "", token: "",
    onActionFailure: event => failures.push(event),
    fetch: async () => new Response("private", { status: 503 }),
  });
  await expect(client.transcribeSpeech({
    audio: new Blob(["private"]), filename: "private.webm",
  })).rejects.toBeInstanceOf(CoreHttpError);
  expect(failures).toEqual([{ action: "speech_transcribe", reason: "http_503", repeat: false }]);
});
