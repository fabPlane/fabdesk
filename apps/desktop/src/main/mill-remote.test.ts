import { afterEach, describe, expect, test } from "bun:test";
import { mkdtempSync, readFileSync, rmSync, statSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { REMOTE_MILL_CHANNELS, type RemoteMillState } from "@fabdesk/protocol";
import { parseMillLink, RemoteMill } from "./mill-remote";

const TOKEN = "t".repeat(43);
const cleanup: Array<() => unknown> = [];
afterEach(async () => {
  for (const c of cleanup.splice(0).reverse()) await c();
});

const JOB = { id: "j1", name: "part", source: "gcode", state: "running", progress: 0.5, warnings: [], createdAt: "2026-12-23T12:00:00Z", fromTheFuture: 1 };
const INFO = { name: "Bench", version: "0.2.0", holdJobs: false, activeJobId: "j1", machine: { label: "Mill", kind: "simulator", connected: true, state: "run" } };

/** A stand-in job server; `mode` changes how it answers. */
function mockServer(port = 0) {
  const s = { mode: "ok" as "ok" | "revoked" | "redirect" | "garbage", uploads: [] as string[], calls: [] as string[], port: 0, stop: () => {} };
  const server = Bun.serve({
    hostname: "127.0.0.1",
    port,
    async fetch(req) {
      const path = new URL(req.url).pathname;
      s.calls.push(`${req.method} ${path}`);
      if (s.mode === "redirect") return Response.redirect("http://127.0.0.1:1/");
      if (s.mode === "garbage") return Response.json({ hello: 1 });
      if (s.mode === "revoked" || req.headers.get("authorization") !== `Bearer ${TOKEN}`) return Response.json({ error: { message: "missing or wrong token" } }, { status: 401 });
      if (path === "/v1/server") return Response.json(INFO);
      if (req.method === "POST" && path === "/v1/jobs") {
        s.uploads.push(String((await req.formData()).get("clientJobId")));
        return Response.json({ job: JOB }, { status: 201 });
      }
      if (path === "/v1/jobs/j1/release") return Response.json({ error: { message: "only someone at the machine can release a job here" } }, { status: 403 });
      return Response.json({ jobs: [JOB] });
    },
  });
  s.port = server.port!;
  s.stop = () => void server.stop(true);
  cleanup.push(s.stop);
  return s;
}

function setup(port: number, dir = mkdtempSync(join(tmpdir(), "remote-mill-")), over: { fetch?: typeof fetch } = {}) {
  cleanup.push(() => rmSync(dir, { recursive: true, force: true }));
  const states: RemoteMillState[] = [];
  const file = join(dir, "addons", "remote.json");
  const mill = new RemoteMill({ file, changed: (s) => states.push(s), pollMs: 20, timeoutMs: 500, ...over });
  cleanup.push(() => mill.stop());
  const until = async (ok: (s: RemoteMillState) => boolean) => {
    for (let i = 0; i < 300; i++) {
      const s = await mill.getState();
      if (ok(s)) return s;
      await Bun.sleep(10);
    }
    throw new Error("timed out");
  };
  return { mill, file, dir, states, until, link: `fabmill://127.0.0.1:${port}?token=${TOKEN}&name=Workshop%20mill` };
}

describe("connection link", () => {
  test("parses host, port, token and name", () => {
    expect(parseMillLink(`  fabmill://192.168.1.5:4330?token=${TOKEN}&name=R%26D \n`)).toEqual({ host: "192.168.1.5", port: 4330, token: TOKEN, name: "R&D" });
    expect(parseMillLink(`fabmill://[fd7a::1]:4330?token=${TOKEN}`).host).toBe("[fd7a::1]");
  });
  test("rejects anything else", () => {
    for (const bad of ["", "http://a:1", "fabmill://a:1", "fabmill://a:1?token=short", `fabmill://u:p@a:1?token=${TOKEN}`, `fabmill://a:1/x?token=${TOKEN}`])
      expect(() => parseMillLink(bad)).toThrow("not a fab_mill connection link");
  });
});

describe("RemoteMill", () => {
  test("pairs, keeps the token private, and reconnects after an app restart", async () => {
    const s = mockServer();
    const a = setup(s.port);
    const state = await a.mill.pair(a.link);
    expect(state).toMatchObject({ status: "online", paired: { name: "Workshop mill" }, jobs: [{ id: "j1", progress: 0.5 }] });
    expect(JSON.stringify(a.states)).not.toContain(TOKEN);
    expect(statSync(a.file).mode & 0o777).toBe(0o600);
    a.mill.stop();
    await setup(s.port, a.dir).until((x) => x.status === "online");
  });

  test("a bad link leaves the working connection alone", async () => {
    const s = mockServer();
    const a = setup(s.port);
    await a.mill.pair(a.link);
    const before = readFileSync(a.file, "utf8");
    await expect(a.mill.pair(a.link.replace(TOKEN, "x".repeat(43)))).rejects.toThrow("refused this link");
    await expect(a.mill.pair(`fabmill://127.0.0.1:1?token=${TOKEN}`)).rejects.toThrow("Could not reach the mill");
    expect(readFileSync(a.file, "utf8")).toBe(before);
    expect((await a.mill.getState()).status).toBe("online");
  });

  test("when the server goes away the jobs stay visible, and it recovers by itself", async () => {
    const s = mockServer();
    const a = setup(s.port);
    await a.mill.pair(a.link);
    s.stop();
    const off = await a.until((x) => x.status === "offline");
    expect(off.jobs).toHaveLength(1);
    await expect(a.mill.jobAction("j1", "cancel")).rejects.toThrow("emergency stop");
    mockServer(s.port);
    expect((await a.until((x) => x.status === "online")).message).toBeUndefined();
  });

  test("a revoked link is reported as such", async () => {
    const s = mockServer();
    const a = setup(s.port);
    await a.mill.pair(a.link);
    s.mode = "revoked";
    await a.until((x) => x.status === "unauthorized");
  });

  test("an upload whose reply is lost is retried with the same id", async () => {
    const s = mockServer();
    let dropped = false;
    const flaky = (async (url: string, init?: RequestInit) => {
      const res = await fetch(url, init);
      if (init?.method !== "POST" || dropped) return res;
      dropped = true; // the server has the job, but its answer never arrives
      throw new TypeError("cable pulled");
    }) as typeof fetch;
    const a = setup(s.port, undefined, { fetch: flaky });
    await a.mill.pair(a.link);
    const file = join(a.dir, "part.gcode");
    writeFileSync(file, "G21\n");
    await a.mill.sendFiles([file]);
    expect(s.uploads).toHaveLength(2);
    expect(s.uploads[0]).toBe(s.uploads[1]!);
  });

  test("the server's refusal reaches the user", async () => {
    const s = mockServer();
    const a = setup(s.port);
    await a.mill.pair(a.link);
    await expect(a.mill.jobAction("j1", "release")).rejects.toThrow("only someone at the machine");
  });

  test("redirects are not followed and unknown answers are explained", async () => {
    const s = mockServer();
    const a = setup(s.port);
    s.mode = "redirect";
    await expect(a.mill.pair(a.link)).rejects.toThrow("Could not reach");
    s.mode = "garbage";
    await expect(a.mill.pair(a.link)).rejects.toThrow("not understood");
  });

  test("disconnecting forgets the token and stops asking", async () => {
    const s = mockServer();
    const a = setup(s.port);
    await a.mill.pair(a.link);
    expect((await a.mill.unpair()).status).toBe("not_paired");
    await Bun.sleep(50);
    const n = s.calls.length;
    await Bun.sleep(100);
    expect(s.calls.length).toBe(n);
    expect(() => statSync(a.file)).toThrow();
  });
});

test("the sandboxed preload's remote mill channel literals match the protocol", () => {
  const preload = readFileSync(join(import.meta.dir, "../preload/index.ts"), "utf8");
  for (const [key, channel] of Object.entries(REMOTE_MILL_CHANNELS)) expect(preload).toContain(`${key}: "${channel}"`);
});
