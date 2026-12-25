import { afterEach, describe, expect, test } from "bun:test";
import { mkdtempSync, readFileSync, rmSync, statSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { PRINTER_CHANNELS, type Printer, type PrintersState } from "@fabdesk/protocol";
import { parseServerUrl } from "./bambuddy";
import { certificate, fakeBambu, type FakeBambuOptions } from "./fake-bambu";
import { Printers } from "./printers";

const cleanup: Array<() => unknown> = [];
afterEach(async () => {
  for (const c of cleanup.splice(0).reverse()) await c();
});

function open(ports: { mqttPort: number; ftpPort: number } = { mqttPort: 1, ftpPort: 1 }, dir = mkdtempSync(join(tmpdir(), "printers-"))) {
  cleanup.push(() => rmSync(dir, { recursive: true, force: true }));
  const file = join(dir, "addons", "printers.json");
  const seen: PrintersState[] = [];
  const printers = new Printers({
    file,
    changed: (s) => seen.push(s),
    bambu: { timeoutMs: 400, retryMs: 30, mqttPort: ports.mqttPort, ftpPort: ports.ftpPort },
    bambuddy: { timeoutMs: 400, pollMs: 20 },
  });
  cleanup.push(() => printers.stop());
  const until = async (ok: (p: Printer, s: PrintersState) => boolean) => {
    for (let i = 0; i < 400; i++) {
      const s = await printers.getState();
      if (s.printers[0] && ok(s.printers[0], s)) return s.printers[0];
      await Bun.sleep(10);
    }
    throw new Error(`timed out: ${JSON.stringify(await printers.getState())}`);
  };
  return { printers, file, dir, seen, until };
}

async function printer(o?: FakeBambuOptions) {
  const fake = await fakeBambu(o);
  cleanup.push(fake.stop);
  return fake;
}

describe("a Bambu Lab printer on the network", () => {
  test("is added with an address and access code, and reports a print as it goes", async () => {
    const fake = await printer();
    const a = open(fake);
    const { printers } = await a.printers.add({ host: "127.0.0.1", accessCode: fake.code, name: "" });
    expect(printers[0]).toMatchObject({ name: "P1S", model: "P1S", serial: fake.serial, connection: "online", activity: "idle", nozzle: 25, bed: 25 });
    fake.report({ gcode_state: "RUNNING", subtask_name: "case.gcode.3mf", mc_percent: 42, mc_remaining_time: 75, layer_num: 12, total_layer_num: 90 });
    await a.until((p) => p.activity === "printing");
    fake.report({ mc_percent: 43 }); // only the change; the rest is kept
    const p = await a.until((x) => x.job?.progress === 0.43);
    expect(p.job).toEqual({ name: "case", progress: 0.43, remainingMinutes: 75, layer: 12, layers: 90 });
    fake.report({ mc_percent: 44, layer_num: "?" }); // a field we cannot read does not hide the others
    await a.until((x) => x.job?.progress === 0.44);
    expect(JSON.stringify(a.seen)).not.toContain(fake.code);
    expect(statSync(a.file).mode & 0o777).toBe(0o600);
  });

  test("a wrong access code and a wrong address are explained, and nothing is saved", async () => {
    const fake = await printer();
    const a = open(fake);
    await expect(a.printers.add({ host: "127.0.0.1", accessCode: "nope", name: "" })).rejects.toThrow("refused the access code");
    await expect(open().printers.add({ host: "127.0.0.1", accessCode: "x", name: "" })).rejects.toThrow("Could not reach");
    await expect(a.printers.add({ host: "http://x/", accessCode: "x", name: "" })).rejects.toThrow("IP address");
    expect(() => statSync(a.file)).toThrow();
    expect((await a.printers.getState()).printers).toEqual([]);
  });

  test("pause, resume and cancel reach the printer", async () => {
    const fake = await printer();
    const a = open(fake);
    const id = (await a.printers.add({ host: "127.0.0.1", accessCode: fake.code, name: "Bench" })).printers[0]!.id;
    fake.report({ gcode_state: "RUNNING" });
    await a.printers.act(id, "pause");
    await a.until((p) => p.activity === "paused");
    await a.printers.act(id, "resume");
    await a.until((p) => p.activity === "printing");
    await a.printers.act(id, "cancel");
    expect(fake.commands).toEqual(["pause", "resume", "stop"]);
  });

  test("says why when the printer refuses commands or does not confirm them", async () => {
    const fake = await printer({ control: false });
    const a = open(fake);
    const id = (await a.printers.add({ host: "127.0.0.1", accessCode: fake.code, name: "" })).printers[0]!.id;
    await expect(a.printers.act(id, "pause")).rejects.toThrow("Developer Mode");
    fake.control = "silent";
    await expect(a.printers.act(id, "cancel")).rejects.toThrow("did not confirm");
  });

  test("comes back by itself after a dropped connection and after an app restart", async () => {
    const fake = await printer();
    fake.status["gcode_state"] = "RUNNING";
    const a = open(fake);
    await a.printers.add({ host: "127.0.0.1", accessCode: fake.code, name: "Bench" });
    fake.drop();
    expect((await a.until((p) => p.connection === "offline")).job).toBeDefined();
    await a.until((p) => p.connection === "online");
    a.printers.stop();
    expect((await open(fake, a.dir).until((p) => p.connection === "online")).name).toBe("Bench");
  });

  test("never sends the access code to another device at the same address", async () => {
    const fake = await printer();
    const a = open(fake);
    await a.printers.add({ host: "127.0.0.1", accessCode: fake.code, name: "" });
    fake.stop();
    const other = await fakeBambu({ mqttPort: fake.mqttPort }, certificate(fake.serial)); // same name, different key
    cleanup.push(other.stop);
    expect((await a.until((p) => p.connection === "unauthorized")).message).toContain("different device");
    expect(other.logins).toEqual([]);
  });

  test("a sliced file is copied to the printer and not started", async () => {
    const fake = await printer();
    const a = open(fake);
    const id = (await a.printers.add({ host: "127.0.0.1", accessCode: fake.code, name: "" })).printers[0]!.id;
    const path = join(a.dir, "case; v2.gcode.3mf");
    writeFileSync(path, "sliced".repeat(50_000));
    expect(await a.printers.sendFile(id, path)).toBe("stored");
    expect(fake.files.get("/case_ v2.gcode.3mf")?.toString()).toBe("sliced".repeat(50_000));
    expect(fake.commands).toEqual([]);
    await expect(a.printers.sendFile(id, join(a.dir, "part.stl"))).rejects.toThrow("sliced file");
  });

  test("adding the same printer again replaces it and keeps its name", async () => {
    const fake = await printer();
    const a = open(fake);
    await a.printers.add({ host: "127.0.0.1", accessCode: fake.code, name: "Bench" });
    fake.code = "87654321";
    const { printers } = await a.printers.add({ host: "127.0.0.1", accessCode: fake.code, name: "" });
    expect(printers.map((p) => p.name)).toEqual(["Bench"]);
    expect(readFileSync(a.file, "utf8")).not.toContain("12345678");
    expect((await a.printers.remove(printers[0]!.id)).printers).toEqual([]);
    expect(readFileSync(a.file, "utf8")).not.toContain(fake.code);
  });
});

describe("Bambuddy", () => {
  const KEY = "bb_test";
  function bambuddy() {
    const s = { key: KEY, mayControl: true, down: false, queueError: "", status: { connected: true, state: "RUNNING", subtask_name: "Gear", progress: 25, remaining_time: 90, layer_num: 3, total_layers: 30, temperatures: { nozzle: 219.6, bed: 60 } } as Record<string, unknown>, calls: [] as string[], url: "" };
    const server = Bun.serve({
      hostname: "127.0.0.1",
      port: 0,
      async fetch(req) {
        const path = new URL(req.url).pathname.replace("/api/v1", "");
        s.calls.push(`${req.method} ${path}`);
        if (s.down) return new Response("bad gateway", { status: 502 });
        if (req.headers.get("x-api-key") !== s.key) return Response.json({ detail: "Not authenticated" }, { status: 401 });
        if (path === "/printers/") return Response.json([{ id: 7, name: "X1C left", model: "X1C", serial_number: "00M00A1" }, { id: 8, name: "A1", model: "A1", serial_number: "03900A1" }]);
        if (path === "/printers/7/status") return Response.json(s.status);
        if (path === "/printers/8/status") return Response.json({ connected: false, state: null });
        if (path === "/printers/7/print/pause") return s.mayControl ? Response.json({ success: true }) : Response.json({ detail: "Missing permission" }, { status: 403 });
        if (path === "/library/files") return Response.json({ id: 31, filename: ((await req.formData()).get("file") as File).name });
        if (path === "/library/files/add-to-queue") {
          s.calls.push(await req.text());
          return Response.json(s.queueError ? { added: [], errors: [{ error: s.queueError }] } : { added: [{ queue_item_id: 1 }], errors: [] });
        }
        return new Response("not found", { status: 404 });
      },
    });
    s.url = `http://127.0.0.1:${server.port}`;
    cleanup.push(() => server.stop(true));
    return s;
  }

  test("one server brings all of its printers, and the key stays private", async () => {
    const s = bambuddy();
    const a = open();
    const state = await a.printers.addServer({ url: `${s.url}/`, apiKey: KEY });
    expect(state.servers).toMatchObject([{ name: "Bambuddy at 127.0.0.1", connection: "online" }]);
    expect(state.printers).toMatchObject([
      { name: "X1C left", activity: "printing", connection: "online", nozzle: 220, bed: 60, job: { name: "Gear", progress: 0.25, remainingMinutes: 90, layer: 3, layers: 30 } },
      { name: "A1", connection: "offline", activity: "other" },
    ]);
    expect(JSON.stringify(a.seen)).not.toContain(KEY);
    a.printers.stop();
    await open(undefined, a.dir).until((p) => p.activity === "printing");
  });

  test("a wrong key, a wrong address and a missing permission are explained", async () => {
    const s = bambuddy();
    const a = open();
    await expect(a.printers.addServer({ url: s.url, apiKey: "wrong" })).rejects.toThrow("refused this API key");
    await expect(a.printers.addServer({ url: s.url, apiKey: "" })).rejects.toThrow("needs an API key");
    await expect(a.printers.addServer({ url: "127.0.0.1:1", apiKey: "" })).rejects.toThrow("Could not reach Bambuddy");
    s.mayControl = false;
    const id = (await a.printers.addServer({ url: s.url, apiKey: KEY })).printers[0]!.id;
    await expect(a.printers.act(id, "pause")).rejects.toThrow("may not control printers");
    s.mayControl = true;
    await a.printers.act(id, "pause");
  });

  test("a file goes to the library and into that printer's queue", async () => {
    const s = bambuddy();
    const a = open();
    const id = (await a.printers.addServer({ url: s.url, apiKey: KEY })).printers[0]!.id;
    const path = join(a.dir, "gear.gcode.3mf");
    writeFileSync(path, "x");
    expect(await a.printers.sendFile(id, path)).toBe("queued");
    expect(s.calls).toContain('{"file_ids":[31],"printer_id":7}');
    s.queueError = "sliced for another model";
    await expect(a.printers.sendFile(id, path)).rejects.toThrow("sliced for another model");
  });

  test("when it stops answering, its printers stay listed as out of date", async () => {
    const s = bambuddy();
    const a = open();
    await a.printers.addServer({ url: s.url, apiKey: KEY });
    s.down = true;
    expect((await a.until((p) => p.connection === "offline")).job?.name).toBe("Gear");
    s.down = false;
    await a.until((p) => p.connection === "online");
    s.key = "rotated";
    await a.until((_p, x) => x.servers[0]!.connection === "unauthorized");
  });

  test("an old status of a printer Bambuddy lost is not shown as a print", async () => {
    const s = bambuddy();
    s.status["connected"] = false;
    const a = open();
    const p = (await a.printers.addServer({ url: s.url, apiKey: KEY })).printers[0]!;
    expect(p).toMatchObject({ connection: "offline", activity: "other", message: "Bambuddy is not connected to this printer." });
    expect(p.job ?? p.nozzle ?? p.bed).toBeUndefined();
    s.status["connected"] = true;
    await a.until((x) => x.job?.name === "Gear" && x.connection === "online");
    s.status["connected"] = false; // lost just now: the last progress is still useful
    expect((await a.until((x) => x.connection === "offline")).job?.name).toBe("Gear");
  });

  test("addresses", () => {
    expect(parseServerUrl("192.168.1.5:8000")).toBe("http://192.168.1.5:8000");
    expect(parseServerUrl("https://prints.example/bb/")).toBe("https://prints.example/bb");
    for (const bad of ["", "file:///etc", "http://u:p@h", "http://h/?a=1"]) expect(() => parseServerUrl(bad)).toThrow("address you open Bambuddy at");
  });
});

test("the sandboxed preload's printer channel literals match the protocol", () => {
  const preload = readFileSync(join(import.meta.dir, "../preload/index.ts"), "utf8");
  for (const [key, channel] of Object.entries(PRINTER_CHANNELS)) expect(preload).toContain(`${key}: "${channel}"`);
});
