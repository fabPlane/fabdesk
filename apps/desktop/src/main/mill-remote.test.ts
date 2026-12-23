import { afterEach, describe, expect, test } from "bun:test";
import { mkdirSync, mkdtempSync, readFileSync, rmSync, statSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { REMOTE_MILL_CHANNELS, type RemoteMill, type RemoteMillsState } from "@fabdesk/protocol";
import { foundMill, type FindMills } from "./mill-discovery";
import { parseMillLink, RemoteMills } from "./mill-remote";

const TOKEN = "t".repeat(43);
const cleanup: Array<() => unknown> = [];
afterEach(async () => {
  for (const c of cleanup.splice(0).reverse()) await c();
});

const JOB = { id: "j1", name: "part", source: "gcode", state: "running", progress: 0.5, warnings: [], createdAt: "2026-12-23T12:00:00Z", fromTheFuture: 1 };
const ID = "0123456789abcdef";
const INFO = { id: ID, name: "Bench", version: "0.2.0", holdJobs: false, activeJobId: "j1", machine: { label: "Mill", kind: "simulator", connected: true, state: "run" } };

/** A stand-in job server; `mode` changes how it answers. */
function mockServer(port = 0) {
  const s = { mode: "ok" as "ok" | "revoked" | "redirect" | "garbage", uploads: [] as string[], pair: "pending" as "pending" | "approved" | "denied" | "expired", calls: [] as string[], id: ID, port: 0, stop: () => {} };
  const server = Bun.serve({
    hostname: "127.0.0.1",
    port,
    async fetch(req) {
      const path = new URL(req.url).pathname;
      s.calls.push(`${req.method} ${path}`);
      if (s.mode === "redirect") return Response.redirect("http://127.0.0.1:1/");
      if (s.mode === "garbage") return Response.json({ hello: 1 });
      if (path.startsWith("/v1/pair")) {
        if (s.pair === "expired") return Response.json({ error: { message: "expired" } }, { status: 404 });
        return Response.json({ id: "r".repeat(43), code: "123456", state: s.pair, ...(s.pair === "approved" ? { token: TOKEN } : {}) });
      }
      if (s.mode === "revoked" || req.headers.get("authorization") !== `Bearer ${TOKEN}`) return Response.json({ error: { message: "missing or wrong token" } }, { status: 401 });
      if (path === "/v1/server") return Response.json({ ...INFO, id: s.id });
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

function setup(port: number, dir = mkdtempSync(join(tmpdir(), "remote-mill-")), over: { fetch?: typeof fetch; find?: FindMills } = {}) {
  cleanup.push(() => rmSync(dir, { recursive: true, force: true }));
  const states: RemoteMillsState[] = [];
  const file = join(dir, "addons", "remote.json");
  const mills = new RemoteMills({ file, changed: (s) => states.push(s), pollMs: 20, timeoutMs: 500, ...over });
  cleanup.push(() => mills.stop());
  const untilAll = async (ok: (s: RemoteMillsState) => boolean) => {
    for (let i = 0; i < 300; i++) {
      const s = await mills.getState();
      if (ok(s)) return s;
      await Bun.sleep(10);
    }
    throw new Error("timed out");
  };
  const until = async (ok: (m: RemoteMill) => boolean) => (await untilAll((s) => s.mills.length > 0 && ok(s.mills[0]!))).mills[0]!;
  const add = async (l = link) => (await mills.add(l)).mills[0]!;
  const link = `fabmill://127.0.0.1:${port}?token=${TOKEN}&name=Workshop%20mill`;
  return { mills, file, dir, states, until, untilAll, add, link };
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

describe("RemoteMills", () => {
  test("pairs, keeps the token private, and reconnects after an app restart", async () => {
    const s = mockServer();
    const a = setup(s.port);
    expect(await a.add()).toMatchObject({ status: "online", name: "Workshop mill", jobs: [{ id: "j1", progress: 0.5 }] });
    expect(JSON.stringify(a.states)).not.toContain(TOKEN);
    expect(statSync(a.file).mode & 0o777).toBe(0o600);
    a.mills.stop();
    await setup(s.port, a.dir).until((x) => x.status === "online");
  });

  test("a bad link leaves the working connection alone", async () => {
    const s = mockServer();
    const a = setup(s.port);
    const { id } = await a.add();
    const before = readFileSync(a.file, "utf8");
    await expect(a.mills.add(a.link.replace(TOKEN, "x".repeat(43)))).rejects.toThrow("refused this link");
    await expect(a.mills.add(`fabmill://127.0.0.1:1?token=${TOKEN}`)).rejects.toThrow("Could not reach the mill");
    expect(readFileSync(a.file, "utf8")).toBe(before);
    expect((await a.mills.getState()).mills[0]!.status).toBe("online");
  });

  test("when the server goes away the jobs stay visible, and it recovers by itself", async () => {
    const s = mockServer();
    const a = setup(s.port);
    const { id } = await a.add();
    s.stop();
    const off = await a.until((x) => x.status === "offline");
    expect(off.jobs).toHaveLength(1);
    await expect(a.mills.jobAction(id, "j1", "cancel")).rejects.toThrow("emergency stop");
    mockServer(s.port);
    expect((await a.until((x) => x.status === "online")).message).toBeUndefined();
  });

  test("a revoked link is reported as such", async () => {
    const s = mockServer();
    const a = setup(s.port);
    const { id } = await a.add();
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
    const { id } = await a.add();
    const file = join(a.dir, "part.gcode");
    writeFileSync(file, "G21\n");
    await a.mills.sendFiles(id, [file]);
    expect(s.uploads).toHaveLength(2);
    expect(s.uploads[0]).toBe(s.uploads[1]!);
  });

  test("the server's refusal reaches the user", async () => {
    const s = mockServer();
    const a = setup(s.port);
    const { id } = await a.add();
    await expect(a.mills.jobAction(id, "j1", "release")).rejects.toThrow("only someone at the machine");
  });

  test("redirects are not followed and unknown answers are explained", async () => {
    const s = mockServer();
    const a = setup(s.port);
    s.mode = "redirect";
    await expect(a.mills.add(a.link)).rejects.toThrow("Could not reach");
    s.mode = "garbage";
    await expect(a.mills.add(a.link)).rejects.toThrow("not understood");
  });

  test("removing a mill forgets its token and stops asking", async () => {
    const s = mockServer();
    const a = setup(s.port);
    const { id } = await a.add();
    expect((await a.mills.remove(id)).mills).toEqual([]);
    expect(readFileSync(a.file, "utf8")).not.toContain(TOKEN);
    await Bun.sleep(50);
    const n = s.calls.length;
    await Bun.sleep(100);
    expect(s.calls.length).toBe(n);
  });

  test("several mills are watched and controlled separately", async () => {
    const one = mockServer();
    const two = mockServer();
    two.id = "fedcba9876543210";
    const a = setup(one.port);
    await a.add();
    const b = (await a.mills.add(`fabmill://127.0.0.1:${two.port}?token=${TOKEN}&name=Second`)).mills[1]!;
    await a.mills.rename(b.id, "  Garage ");
    one.stop();
    const s = await a.untilAll((x) => x.mills[0]!.status === "offline");
    expect(s.mills.map((m) => [m.name, m.status])).toEqual([["Workshop mill", "offline"], ["Garage", "online"]]);
    await a.mills.jobAction(b.id, "j1", "pause");
    expect(two.calls).toContain("POST /v1/jobs/j1/pause");
    expect(one.calls.some((c) => c.startsWith("POST"))).toBe(false);
    a.mills.stop();
    expect((await setup(0, a.dir).mills.getState()).mills.map((m) => m.name)).toEqual(["Workshop mill", "Garage"]);
  });

  test("a mill that moved to a new address replaces the old entry and keeps its name", async () => {
    const old = mockServer();
    const a = setup(old.port);
    const { id } = await a.add();
    await a.mills.rename(id, "Mine");
    const moved = mockServer();
    const { mills } = await a.mills.add(`fabmill://127.0.0.1:${moved.port}?token=${TOKEN}`);
    expect(mills).toMatchObject([{ id, name: "Mine", address: `127.0.0.1:${moved.port}` }]);
  });

  test("a connection saved by the first version is kept", async () => {
    const s = mockServer();
    const dir = mkdtempSync(join(tmpdir(), "remote-mill-"));
    mkdirSync(join(dir, "addons"));
    writeFileSync(join(dir, "addons", "remote.json"), JSON.stringify({ host: "127.0.0.1", port: s.port, token: TOKEN, name: "Old" }));
    expect((await setup(s.port, dir).until((m) => m.status === "online")).name).toBe("Old");
  });
});

describe("finding mills on the network", () => {
  function finder(port: number) {
    const f = { looking: 0, found: [{ id: ID, name: "Bench", host: "127.0.0.1", port }] };
    const find: FindMills = (on) => {
      f.looking++;
      on.changed(f.found);
      return () => f.looking--;
    };
    return { f, find };
  }

  test("nothing is searched until it is turned on; the choice is remembered", async () => {
    const { f, find } = finder(1);
    const a = setup(1, undefined, { find });
    expect((await a.mills.getState()).discovery).toEqual({ enabled: false, found: [] });
    expect(f.looking).toBe(0);
    expect((await a.mills.setDiscovery(true)).discovery.found).toEqual([{ id: ID, name: "Bench", address: "127.0.0.1:1" }]);
    a.mills.stop();
    expect(f.looking).toBe(0);
    const b = setup(1, a.dir, { find });
    expect((await b.mills.getState()).discovery.enabled).toBe(true);
    expect((await b.mills.setDiscovery(false)).discovery).toEqual({ enabled: false, found: [] });
    expect(f.looking).toBe(0);
  });

  test("a found mill is added once its code is approved there, and then leaves the found list", async () => {
    const s = mockServer();
    const a = setup(s.port, undefined, { find: finder(s.port).find });
    await a.mills.setDiscovery(true);
    const asked = await a.mills.ask(ID);
    expect(asked.asking).toEqual({ id: ID, name: "Bench", code: "123456" });
    await Bun.sleep(60);
    expect((await a.mills.getState()).mills).toEqual([]);
    s.pair = "approved";
    const done = await a.untilAll((x) => x.mills.length === 1 && !x.asking);
    expect(done.mills[0]).toMatchObject({ name: "Bench", status: "online" });
    expect(done.discovery.found).toEqual([]);
    expect(JSON.stringify(a.states)).not.toContain(TOKEN);
    expect(JSON.stringify(a.states)).not.toContain("r".repeat(43));
  });

  test("a refusal, a timeout and giving up all end the wait", async () => {
    const s = mockServer();
    const a = setup(s.port, undefined, { find: finder(s.port).find });
    await a.mills.setDiscovery(true);
    for (const [answer, text] of [["denied", "refused"], ["expired", "in time"]] as const) {
      s.pair = "pending";
      await a.mills.ask(ID);
      s.pair = answer;
      expect((await a.untilAll((x) => !x.asking)).message).toContain(text);
    }
    s.pair = "pending";
    await a.mills.ask(ID);
    expect((await a.mills.stopAsking()).asking).toBeUndefined();
    s.pair = "approved";
    await Bun.sleep(100);
    expect((await a.mills.getState()).mills).toEqual([]);
  });

  test("giving up while the approved mill is being contacted does not add it", async () => {
    const s = mockServer();
    s.pair = "approved";
    let contacted = () => {};
    let answer = () => {};
    const contact = new Promise<void>((r) => (contacted = r));
    const gate = new Promise<void>((r) => (answer = r));
    const slow = (async (url: string, init?: RequestInit) => {
      if (url.endsWith("/v1/server")) {
        contacted();
        await gate;
      }
      return fetch(url, init);
    }) as typeof fetch;
    const a = setup(s.port, undefined, { find: finder(s.port).find, fetch: slow });
    await a.mills.setDiscovery(true);
    await a.mills.ask(ID);
    await contact;
    await a.mills.stopAsking();
    answer();
    await Bun.sleep(100);
    expect((await a.mills.getState()).mills).toEqual([]);
    expect(readFileSync(a.file, "utf8")).not.toContain(TOKEN);
  });

  test("announcements are checked before they are shown", () => {
    const from = (address: string) => ({ address, family: "IPv4" as const, port: 5353, size: 1 });
    expect(foundMill({ port: 4330, txt: { id: ID, name: "Work\u202eshop" }, referer: from("192.168.1.5") })).toEqual({ id: ID, name: "Workshop", host: "192.168.1.5", port: 4330 });
    expect(foundMill({ port: 4330, txt: { id: "x" }, referer: from("192.168.1.5") })).toBeNull();
    expect(foundMill({ port: 0, txt: { id: ID }, referer: from("192.168.1.5") })).toBeNull();
    expect(foundMill({ port: 1, txt: { id: ID }, referer: from("evil.example/?") })).toBeNull();
  });
});

test("the sandboxed preload's remote mill channel literals match the protocol", () => {
  const preload = readFileSync(join(import.meta.dir, "../preload/index.ts"), "utf8");
  for (const [key, channel] of Object.entries(REMOTE_MILL_CHANNELS)) expect(preload).toContain(`${key}: "${channel}"`);
});
