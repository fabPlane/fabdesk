import { describe, expect, test } from "bun:test";
import { mkdir, mkdtemp, readFile, rm, writeFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { createRegistry, ToolError, type BoardAdoptResult, type CoreServices } from "../src";
import { edit } from "@fabdesk/board-workflow";
import { adoptCandidate, designFileHashes } from "../src/board-adopt";
import { contextFactory, mockServices, tempProject } from "./mock-services";

const empty = { removed: {}, added: {}, changed: {} };
const result = (over: Partial<BoardAdoptResult> = {}): BoardAdoptResult => ({
  delta: { removed: { KOT_PCB_TRACE: 10 }, added: { KOT_PCB_TRACE: 14 }, changed: { KOT_PCB_FOOTPRINT: 1 } },
  zoneRefill: { refilled: true }, residual: empty, targetSha256Before: "a".repeat(64), targetSha256After: "b".repeat(64), timingsMs: { commit: 89 }, kicadCli: "kicad-cli", ...over,
});

async function setup(adopt?: (i: { target: string; candidate: string }) => Promise<BoardAdoptResult>, recovery?: <T>(dir: string, replace: () => Promise<T>) => Promise<T>) {
  const project = await tempProject("adopt");
  const seen: Array<{ target: string; candidate: string }> = [];
  const base = mockServices([project]);
  const services: CoreServices = {
    ...base,
    ...(recovery ? { design: { ...base.design, withSavedFilesRecovery: recovery } } : {}),
    boardAdopt: { adopt: async (i) => (seen.push(i), adopt ? adopt(i) : result()) },
  };
  const def = createRegistry().get("board_job")!;
  const ctx = () => contextFactory(services, project)({ def, projectRef: undefined, signal: new AbortController().signal, progress: () => {} } as never);
  return { project, seen, ctx, services };
}
const sha = async (s: string) => (await import("node:crypto")).createHash("sha256").update(s).digest("hex");

describe("adoptCandidate", () => {
  test("retains a checkpoint, applies the PCB delta once and reports it", async () => {
    const { project, seen, ctx } = await setup();
    await writeFile(join(project.dir, "board.kicad_pcb"), "(kicad_pcb)");
    const candidate = join(await mkdtemp(join(tmpdir(), "cand-")), "c.kicad_pcb");
    await writeFile(candidate, "(kicad_pcb)");
    const r = await adoptCandidate(await ctx(), { candidate, board: "board.kicad_pcb", reason: "test" });
    expect(seen).toHaveLength(1);
    expect(seen[0]!.target).toBe(join(project.dir, "board.kicad_pcb"));
    expect(r.text).toContain("removed trace 10; added trace 14; changed footprint 1");
    expect(r.text).toContain("residual none");
    expect(r.clean).toBe(true);
    expect(r.data.checkpointId).toMatch(/^task-/);
  });

  for (const [name, runDrc, headline] of [
    ["only open connections", async () => ({ violations: [], unconnected: [], schematicParity: [], raw: {}, counts: { errors: 0, warnings: 0, unconnected: 3 } }), "Adopted with open connections on the saved board"],
    ["a DRC that could not run", async () => { throw new Error("kicad-cli unavailable"); }, "Adopted (saved board not verified)"],
  ] as const) test(`headlines ${name} on the saved board`, async () => {
    const { project, ctx, services } = await setup();
    await writeFile(join(project.dir, "board.kicad_pcb"), "(kicad_pcb saved)");
    const candidate = join(await mkdtemp(join(tmpdir(), "cand-")), "c.kicad_pcb");
    await writeFile(candidate, "(kicad_pcb candidate)");
    services.kicad.runDrc = runDrc as never;
    await expect(adoptCandidate(await ctx(), {candidate,board:"board.kicad_pcb",reason:"test"})).rejects.toThrow("Save refused: unknown");
    expect(await readFile(join(project.dir,"board.kicad_pcb"),"utf8")).toBe("(kicad_pcb saved)");
  });

  test("reports the saved board's DRC errors instead of the candidate score", async () => {
    const { project, ctx, services } = await setup();
    await writeFile(join(project.dir, "board.kicad_pcb"), "(kicad_pcb saved)");
    const candidate = join(await mkdtemp(join(tmpdir(), "cand-")), "c.kicad_pcb");
    await writeFile(candidate, "(kicad_pcb candidate)");
    let options: any;
    services.kicad.runDrc = async (_cli, opts) => { options = opts; return { violations: [], unconnected: [], schematicParity: [], raw: {}, counts: { errors: 85, warnings: 1, unconnected: 2 } }; };
    await expect(adoptCandidate(await ctx(), {candidate,board:"board.kicad_pcb",reason:"test"})).rejects.toThrow("Save refused: unknown");
  });

  test("new via-in-pad and engine fill/cap stamps require recorded manufacturing decisions", async () => {
    const { project, ctx, seen } = await setup();
    const base = `(kicad_pcb (footprint "Pkg:X" (at 1 1) (property "Reference" "U1") (pad "1" smd rect (at 0 0) (size 1 1) (layers "F.Cu") (net "GND"))))`;
    await writeFile(join(project.dir, "board.kicad_pcb"), base);
    const dir = await mkdtemp(join(tmpdir(), "cand-")), candidate = join(dir, "c.kicad_pcb");
    await writeFile(candidate, base.slice(0, -1) + `(via (at 1 1) (size 0.6) (drill 0.3) (layers "F.Cu" "B.Cu") (net "GND") (uuid "new-via") (filling yes) (capping yes)))`);
    await expect(adoptCandidate(await ctx(), { candidate, board: "board.kicad_pcb", reason: "router" })).rejects.toThrow("new via(s) in solder pads");
    expect(seen).toHaveLength(0);
    await mkdir(join(project.dir, ".fabdesk/board/requirements"), { recursive: true });
    await writeFile(join(project.dir, ".fabdesk/board/requirements/acceptance.json"), JSON.stringify({ manufacturing_rules: { via_in_pad: { allow: true, basis: "approved dense BGA process" } } }));
    await expect(adoptCandidate(await ctx(), { candidate, board: "board.kicad_pcb", reason: "router" })).rejects.toThrow("filled/capped fabrication attributes");
    expect(seen).toHaveLength(0);
    await writeFile(join(project.dir, ".fabdesk/board/requirements/acceptance.json"), JSON.stringify({ manufacturing_rules: { via_in_pad: { allow: true, basis: "approved dense BGA process" }, filled_capped_vias: { allow: true, basis: "specified in supplier order" } } }));
    await adoptCandidate(await ctx(), { candidate, board: "board.kicad_pcb", reason: "explicit process" });
    expect(seen).toHaveLength(1);
  });

  test("a failed saved-board check cannot borrow a passing score or replace earlier evidence", async () => {
    const { project, ctx, services } = await setup();
    await writeFile(join(project.dir, "board.kicad_pcb"), "(kicad_pcb)");
    await mkdir(join(project.dir, "reports"), { recursive: true });
    await writeFile(join(project.dir, "reports/drc.json"), "previous measurement");
    const candidate = join(await mkdtemp(join(tmpdir(), "cand-")), "c.kicad_pcb");
    await writeFile(candidate, "(kicad_pcb)");
    services.kicad.runDrc = async () => { throw Error("native check unavailable"); };
    await expect(adoptCandidate(await ctx(), {candidate,board:"board.kicad_pcb",reason:"test"})).rejects.toThrow("Save refused: unknown");
    expect(await readFile(join(project.dir,"reports/drc.json"),"utf8")).toBe("previous measurement");
  });

  test("applies onto the board it is given, never board.kicad_pcb by default", async () => {
    const { project, seen, ctx } = await setup();
    await writeFile(join(project.dir, "board.kicad_pcb"), "(kicad_pcb main)");
    await writeFile(join(project.dir, "panel.kicad_pcb"), "(kicad_pcb panel)");
    const candidate = join(await mkdtemp(join(tmpdir(), "cand-")), "panel.kicad_pcb");
    await writeFile(candidate, "(kicad_pcb panel edited)");
    await adoptCandidate(await ctx(), { candidate, board: "panel.kicad_pcb", reason: "panel" });
    expect(seen.map((s) => s.target)).toEqual([join(project.dir, "panel.kicad_pcb")]);
    await expect(adoptCandidate(await ctx(), { candidate, board: "missing.kicad_pcb", reason: "x" })).rejects.toThrow(/target board not found in the project: missing.kicad_pcb/);
    await expect(adoptCandidate(await ctx(), { candidate, board: "../elsewhere.kicad_pcb", reason: "x" })).rejects.toThrow(/escapes the project/);
    expect(seen).toHaveLength(1);
  });

  test("refuses a non-board candidate and the target itself", async () => {
    const { project, ctx } = await setup();
    await writeFile(join(project.dir, "board.kicad_pcb"), "(kicad_pcb)");
    await expect(adoptCandidate(await ctx(), { candidate: "c.txt", board: "board.kicad_pcb", reason: "x" })).rejects.toThrow(/must be a .kicad_pcb/);
    await expect(adoptCandidate(await ctx(), { candidate: join(project.dir, "board.kicad_pcb"), board: "board.kicad_pcb", reason: "x" })).rejects.toThrow(/is the target/);
  });

  test("carries origin.json's extra files (an edit's library footprint, acceptance.json) and the stackup the KiCad commit cannot", async () => {
    const { project, ctx } = await setup();
    const stack = (er: string) => `(kicad_pcb\n  (setup\n    (stackup\n      (layer "dielectric 1" (type "core") (epsilon_r ${er}))))\n  (footprint "x"))\n`;
    await writeFile(join(project.dir, "board.kicad_pcb"), stack("4.5"));
    await mkdir(join(project.dir, "Parts.pretty"), { recursive: true });
    await writeFile(join(project.dir, "Parts.pretty/FIT_P2.kicad_mod"), "old hole");
    const dir = await mkdtemp(join(tmpdir(), "cand-"));
    const candidate = join(dir, "board.kicad_pcb");
    await writeFile(candidate, stack("4.17"));
    await mkdir(join(dir, "Parts.pretty"), { recursive: true });
    await writeFile(join(dir, "Parts.pretty/FIT_P2.kicad_mod"), "new hole");
    await writeFile(join(dir, "origin.json"), JSON.stringify({ project: project.dir, files: await designFileHashes(project.dir), extra: { "Parts.pretty/FIT_P2.kicad_mod": await sha("old hole") } }));
    const r = await adoptCandidate(await ctx(), { candidate, board: "board.kicad_pcb", reason: "hole" });
    expect(r.data.designFiles).toEqual(["Parts.pretty/FIT_P2.kicad_mod"]);
    expect(await readFile(join(project.dir, "Parts.pretty/FIT_P2.kicad_mod"), "utf8")).toBe("new hole");
    expect(await readFile(join(project.dir, "board.kicad_pcb"), "utf8")).toBe(stack("4.17"));
    expect(r.text).toContain("stackup written from the candidate");
    // Isolate a library-only stale change from the already adopted stackup.
    await writeFile(join(project.dir, "board.kicad_pcb"), stack("4.5"));
    // the project's library footprint moved on since the candidate: refused, nothing written
    await writeFile(join(project.dir, "Parts.pretty/FIT_P2.kicad_mod"), "someone else's hole");
    await expect(adoptCandidate(await ctx(), { candidate, board: "board.kicad_pcb", reason: "hole" })).rejects.toThrow(/Parts.pretty\/FIT_P2.kicad_mod changed in the project/);
  });

  test("carries changed schematic sheets, keeps the previous copy, and refuses when the project moved on", async () => {
    const { project, ctx } = await setup();
    await writeFile(join(project.dir, "board.kicad_pcb"), "(kicad_pcb)");
    await writeFile(join(project.dir, "board.kicad_sch"), "original sheet");
    const dir = await mkdtemp(join(tmpdir(), "cand-"));
    const candidate = join(dir, "c.kicad_pcb");
    await writeFile(candidate, "(kicad_pcb edited)");
    await writeFile(join(dir, "board.kicad_sch"), "edited sheet");
    await writeFile(join(dir, "origin.json"), JSON.stringify({ project: project.dir, files: await designFileHashes(project.dir) }));
    const r = await adoptCandidate(await ctx(), { candidate, board: "board.kicad_pcb", reason: "edit" });
    expect(r.data.designFiles).toEqual(["board.kicad_sch"]);
    expect(await readFile(join(project.dir, "board.kicad_sch"), "utf8")).toBe("edited sheet");
    expect(r.text).toContain("previous copies");

    // the project's sheet moved on after another candidate was computed
    await writeFile(join(project.dir, "board.kicad_sch"), "someone else's newer sheet");
    const dir2 = await mkdtemp(join(tmpdir(), "cand-"));
    await mkdir(dir2, { recursive: true });
    await writeFile(join(dir2, "c.kicad_pcb"), "(kicad_pcb 2)");
    await writeFile(join(dir2, "board.kicad_sch"), "yet another");
    await writeFile(join(dir2, "origin.json"), JSON.stringify({ project: project.dir, files: { "board.kicad_pcb": await sha("(kicad_pcb)"), "board.kicad_sch": await sha("edited sheet") } }));
    await expect(adoptCandidate(await ctx(), { candidate: join(dir2, "c.kicad_pcb"), board: "board.kicad_pcb", reason: "late" })).rejects.toThrow(/changed in the project since/);
  });

  async function withSheetCandidate(project: { dir: string }) {
    await writeFile(join(project.dir, "board.kicad_pcb"), "(kicad_pcb original)");
    await writeFile(join(project.dir, "board.kicad_sch"), "original sheet");
    const dir = await mkdtemp(join(tmpdir(), "cand-"));
    await writeFile(join(dir, "c.kicad_pcb"), "(kicad_pcb edited)");
    await writeFile(join(dir, "board.kicad_sch"), "edited sheet");
    await writeFile(join(dir, "power.kicad_sch"), "new sheet");
    const req = join(".fabdesk", "board", "requirements");
    await mkdir(join(project.dir, req), { recursive: true });
    await mkdir(join(dir, req), { recursive: true });
    await writeFile(join(project.dir, req, "circuit.json"), "old circuit");
    await writeFile(join(dir, req, "circuit.json"), "edited circuit");
    await writeFile(join(dir, req, "mechanical.json"), "new anchors");
    await writeFile(join(dir, "origin.json"), JSON.stringify({ project: project.dir, files: await designFileHashes(project.dir) }));
    return join(dir, "c.kicad_pcb");
  }

  test("adopts edited and new requirements along with the sheets", async () => {
    const { project, ctx } = await setup();
    const candidate = await withSheetCandidate(project);
    const r = await adoptCandidate(await ctx(), { candidate, board: "board.kicad_pcb", reason: "ECO" });
    expect(r.data.designFiles).toContain(join(".fabdesk", "board", "requirements", "circuit.json"));
    expect(await readFile(join(project.dir, ".fabdesk/board/requirements/circuit.json"), "utf8")).toBe("edited circuit");
    expect(await readFile(join(project.dir, ".fabdesk/board/requirements/mechanical.json"), "utf8")).toBe("new anchors");
  });

  test("refuses stale requirements, including a concurrently created requirement", async () => {
    for (const name of ["circuit.json", "mechanical.json"]) {
      const { project, ctx, seen } = await setup();
      const candidate = await withSheetCandidate(project);
      await writeFile(join(project.dir, ".fabdesk/board/requirements", name), "newer requirement");
      await expect(adoptCandidate(await ctx(), { candidate, board: "board.kicad_pcb", reason: "ECO" })).rejects.toThrow(/changed in the project since/);
      expect(seen).toHaveLength(0);
      expect(await readFile(join(project.dir, ".fabdesk/board/requirements", name), "utf8")).toBe("newer requirement");
      expect(await readFile(join(project.dir, "board.kicad_sch"), "utf8")).toBe("original sheet");
    }
  });

  test("refuses a newer PCB both before admission and after saved-file recovery", async () => {
    for (const duringRecovery of [false, true]) {
      const { project, ctx, services, seen } = await setup();
      const candidate = await withSheetCandidate(project);
      const change = () => writeFile(join(project.dir, "board.kicad_pcb"), "(kicad_pcb newer)");
      if (duringRecovery) services.design.withSavedFilesRecovery = async (_dir, apply) => { await change(); return apply(); };
      else await change();
      await expect(adoptCandidate(await ctx(), { candidate, board: "board.kicad_pcb", reason: "ECO" })).rejects.toThrow(/board.kicad_pcb changed/);
      expect(seen).toHaveLength(0);
      expect(await readFile(join(project.dir, "board.kicad_pcb"), "utf8")).toBe("(kicad_pcb newer)");
      expect(await readFile(join(project.dir, "board.kicad_sch"), "utf8")).toBe("original sheet");
    }
  });

  test("all or nothing: a failing KiCad commit puts the sheets (and a half-written board) back and says so", async () => {
    const { project, ctx } = await setup(async (i) => {
      await writeFile(i.target, "(kicad_pcb half written)");
      throw new Error("IPC commit refused");
    });
    const candidate = await withSheetCandidate(project);
    const err = await adoptCandidate(await ctx(), { candidate, board: "board.kicad_pcb", reason: "edit" }).then(() => null, (e: Error) => e);
    expect(err?.message).toContain("IPC commit refused");
    expect(err?.message).toContain("The project was restored");
    expect(await readFile(join(project.dir, "board.kicad_sch"), "utf8")).toBe("original sheet");
    expect(await readFile(join(project.dir, "board.kicad_pcb"), "utf8")).toBe("(kicad_pcb original)");
    expect(await readFile(join(project.dir, "power.kicad_sch")).catch(() => null)).toBeNull();
    expect(await readFile(join(project.dir, ".fabdesk/board/requirements/circuit.json"), "utf8")).toBe("old circuit");
    expect(await readFile(join(project.dir, ".fabdesk/board/requirements/mechanical.json")).catch(() => null)).toBeNull();
  });

  test("when the restore itself fails, the error names each file that differs and where its copy was", async () => {
    const { project, ctx } = await setup(async (i) => {
      await writeFile(i.target, "(kicad_pcb half written)");
      await rm(join(project.dir, ".fabdesk", "board", "adopt"), { recursive: true, force: true });
      throw new Error("IPC lost");
    });
    const candidate = await withSheetCandidate(project);
    const err = await adoptCandidate(await ctx(), { candidate, board: "board.kicad_pcb", reason: "edit" }).then(() => null, (e: Error) => e);
    expect(err?.message).toContain("Restoring the project also failed");
    expect(err?.message).toContain("board.kicad_pcb (previous copy: .fabdesk/board/adopt/");
    expect(err?.message).toContain("board.kicad_sch (previous copy:");
    expect(err?.message).not.toContain("power.kicad_sch");
  });

  // what the bundled KiCad (bridge) or an old kicad-cli says about a board saved by KiCad nightly
  const tooNew = "FabPlane PCB bridge 502 on /sessions: socket /x/api.sock closed by peer\n--- kicad-cli output ---\n[err] Failed to load board: KiCad was unable to open this file because it was created with a more recent version than the one you are running.\n[err] \n[err] To open it you will need to upgrade KiCad to version 10.99 or later (file format dated 20261025 or later).";

  test("a bridge that cannot open the board (newer file format) holds no session on it: the KiCad commit goes ahead with the selected kicad-cli", async () => {
    const { project, seen, ctx } = await setup(undefined, async () => {
      throw new Error(tooNew);
    });
    const candidate = await withSheetCandidate(project);
    const r = await adoptCandidate(await ctx(), { candidate, board: "board.kicad_pcb", reason: "edit" });
    expect(seen).toHaveLength(1);
    expect(r.data.via).toBe("ipc");
    expect(r.text).toContain("the PCB bridge's KiCad cannot open this board (it needs KiCad 10.99 or later, file format 20261025), so no live KiCad session holds it; applied as one KiCad commit with kicad-cli");
    expect(await readFile(join(project.dir, "board.kicad_sch"), "utf8")).toBe("edited sheet");
  });

  test("no KiCad here opens the board: the candidate is written as a file, read back, with the sheets and the same checkpoint", async () => {
    const { project, seen, ctx } = await setup(async () => {
      throw new ToolError(`KiCad could not open the board: ${tooNew}`, "precondition");
    }, async () => {
      throw new Error(tooNew);
    });
    const big = `(kicad_pcb (version 20261025)\n\t(footprint "L:X" (uuid "00000000-0000-4000-8000-000000000001") (at 1 2))\n\t(segment (start 0 0) (end 1 0) (uuid "00000000-0000-4000-8000-000000000002"))\n)\n`;
    const candidate = await withSheetCandidate(project);
    await writeFile(join(project.dir, "board.kicad_pcb"), big);
    const originPath = join(candidate, "..", "origin.json");
    const origin = JSON.parse(await readFile(originPath, "utf8"));
    origin.files["board.kicad_pcb"] = await sha(big);
    await writeFile(originPath, JSON.stringify(origin));
    const moved = big.replace("(at 1 2)", "(at 5 2)").replace(/\t\(segment[^\n]*\n/,
        '\t(via (at 3 3) (uuid "00000000-0000-4000-8000-000000000003"))\n',
      );
    await writeFile(candidate, moved);
    const r = await adoptCandidate(await ctx(), { candidate, board: "board.kicad_pcb", reason: "edit" });
    expect(seen).toHaveLength(1);
    expect(r.data.via).toBe("file");
    expect(await readFile(join(project.dir, "board.kicad_pcb"), "utf8")).toBe(moved);
    expect(await readFile(join(project.dir, "board.kicad_sch"), "utf8")).toBe("edited sheet");
    expect(r.text).toContain("written as a file, not as a KiCad commit");
    expect(r.text).toContain("cannot open this board: it needs KiCad 10.99 or later");
    expect(r.text).toContain("removed trace 1; added via 1; changed footprint 1");
    expect(r.data.checkpointId).toMatch(/^task-/);
    expect(r.clean).toBe(true);
  });

  test("any other bridge or KiCad failure still refuses: nothing is written as a file", async () => {
    const bridgeDown = await setup(undefined, async () => {
      throw new Error("FabPlane PCB bridge 502 on /sessions: socket closed by peer");
    });
    const c1 = await withSheetCandidate(bridgeDown.project);
    await expect(adoptCandidate(await bridgeDown.ctx(), { candidate: c1, board: "board.kicad_pcb", reason: "edit" })).rejects.toThrow(/socket closed by peer/);
    expect(bridgeDown.seen).toHaveLength(0);
    expect(await readFile(join(bridgeDown.project.dir, "board.kicad_pcb"), "utf8")).toBe("(kicad_pcb original)");
    const cliBroken = await setup(async () => {
      throw new ToolError("KiCad could not open the board: segmentation fault", "precondition");
    });
    const c2 = await withSheetCandidate(cliBroken.project);
    await expect(adoptCandidate(await cliBroken.ctx(), { candidate: c2, board: "board.kicad_pcb", reason: "edit" })).rejects.toThrow(/segmentation fault.*The project was restored/s);
    expect(await readFile(join(cliBroken.project.dir, "board.kicad_pcb"), "utf8")).toBe("(kicad_pcb original)");
    expect(await readFile(join(cliBroken.project.dir, "board.kicad_sch"), "utf8")).toBe("original sheet");
  });

  test("the candidate's DRC exclusions go into the project file (that key only), and not after the project's moved on", async () => {
    const { project, ctx, services } = await setup(async ({target,candidate})=>{await writeFile(target,await readFile(candidate));return result();});
    const u=(n:number)=>`00000000-0000-4000-8000-${String(n).padStart(12,'0')}`;
    const fp=(n:number,x:number)=>`(footprint "Conn:JST" (layer "F.Cu") (uuid "${u(n)}") (at ${x} 10 0) (property "Reference" "J${n}"))`;
    const source=`(kicad_pcb ${fp(1,10)} ${fp(2,20)} ${fp(3,40)})`;
    const after=`(kicad_pcb ${fp(1,10)} ${fp(2,40)} ${fp(3,20)})`;
    const oldKey=`courtyards_overlap|15000000|10000000|${u(1)}|${u(2)}`;
    const newKey=`courtyards_overlap|15000000|10000000|${u(1)}|${u(3)}`;
    const ex=(k:string)=>({board:{design_settings:{drc_exclusions:[[k,"Intentional Overlap"]],rules:{min_clearance:0.1}}},net_settings:{classes:[{name:"Default",clearance:0.2}]}});
    const projPro=JSON.stringify(ex(oldKey));
    await writeFile(join(project.dir,'board.kicad_pcb'),source);
    await writeFile(join(project.dir,'board.kicad_pro'),projPro);
    const dir=await mkdtemp(join(tmpdir(),'cand-')), candidate=join(dir,'board.kicad_pcb');
    await writeFile(candidate,after);
    await writeFile(join(dir,'board.kicad_pro'),JSON.stringify(ex(newKey)));
    services.kicad.runDrc=async(_,o)=>{
      const moved=(await readFile(o.board,'utf8')).includes(fp(3,20));
      await writeFile(o.outFile,JSON.stringify({violations:[{type:'courtyards_overlap',severity:'error',excluded:true,items:[{uuid:u(1)},{uuid:u(moved?3:2)}]}],unconnected_items:[]}));
      return {violations:[],unconnected:[],schematicParity:[],counts:{errors:0,warnings:0,unconnected:0}};
    };
    const was=edit.exclusionsText(edit.readDrcExclusions(projPro));
    await writeFile(join(dir,'origin.json'),JSON.stringify({project:project.dir,files:await designFileHashes(project.dir),exclusions:{file:'board.kicad_pro',sha256:await sha(was)}}));
    const saved=await adoptCandidate(await ctx(),{candidate,board:'board.kicad_pcb',reason:'edit'});
    expect(saved.data.drcExclusions).toBe(1);
    const written=JSON.parse(await readFile(join(project.dir,'board.kicad_pro'),'utf8'));
    expect(written).toEqual(ex(newKey));
    const receipt=JSON.parse(await readFile(join(project.dir,`.fabdesk/board/save-check/${await sha(after)}.json`),'utf8'));
    expect(receipt.rules.find((r:any)=>r.id==='native-exclusions').after).toMatchObject([{from:oldKey,to:newKey,how:'replaced'}]);
    await writeFile(join(project.dir,'board.kicad_pro'),JSON.stringify(ex('someone|else|a|b')));
    await expect(adoptCandidate(await ctx(),{candidate,board:'board.kicad_pcb',reason:'edit'})).rejects.toThrow(/changed in the project since/);
  });});

for (const custom of [false,true]) test(`via policy uses exact ${custom ? "custom circular" : "roundrect corner"} copper`,async()=>{
 const {project,ctx,seen}=await setup();
 const shape=custom ? '(pad "1" smd custom (at 0 0) (size 0.2 0.2) (layers "F.Cu") (net "GND") (options (anchor circle)) (primitives (gr_circle (center 0 0) (end 1 0) (width 0) (fill yes))))' : '(pad "1" smd roundrect (at 0 0) (size 2 2) (roundrect_rratio 0.25) (layers "F.Cu") (net "GND"))';
 const board=`(kicad_pcb (footprint "X" (at 0 0) (property "Reference" "U1") ${shape}))`;
 await writeFile(join(project.dir,"board.kicad_pcb"),board);const dir=await mkdtemp(join(tmpdir(),"via-exact-")),candidate=join(dir,"candidate.kicad_pcb");
 await writeFile(candidate,board.slice(0,-1)+` (via (at ${custom ? "0.7 0" : "0.95 0.95"}) (size 0.6) (drill ${custom ? "0.3" : "0.1"}) (layers "F.Cu" "B.Cu") (net "GND") (uuid "new")))`);
 if(custom) {await expect(adoptCandidate(await ctx(),{candidate,board:"board.kicad_pcb",reason:"exact custom geometry"})).rejects.toThrow("new via(s) in solder pads");expect(seen).toHaveLength(0);}
 else {await adoptCandidate(await ctx(),{candidate,board:"board.kicad_pcb",reason:"clear roundrect corner"});expect(seen).toHaveLength(1);}
});

test("via policy counts a via in a chamfered corner as in the pad (a superset) without changing the canonical board", async () => {
  const { project, ctx, seen } = await setup();
  const board = '(kicad_pcb (footprint "X" (at 0 0) (property "Reference" "U1") (pad "1" smd roundrect (at 0 0) (size 2 2) (roundrect_rratio 0) (chamfer_ratio 0.4) (chamfer bottom_right) (layers "F.Cu") (net "GND"))))';
  const target = join(project.dir, "board.kicad_pcb");
  await writeFile(target, board);
  const dir = await mkdtemp(join(tmpdir(), "via-chamfer-")), candidate = join(dir, "candidate.kicad_pcb");
  await writeFile(candidate, board.slice(0, -1) + ' (via (at 0.95 0.95) (size 0.2) (drill 0.1) (layers "F.Cu" "B.Cu") (net "GND") (uuid "new")))');
  await expect(adoptCandidate(await ctx(), { candidate, board: "board.kicad_pcb", reason: "verify chamfer superset" })).rejects.toThrow("new via(s) in solder pads");
  expect(seen).toHaveLength(0);
  expect(await readFile(target, "utf8")).toBe(board);
});

for (const extra of [false, true]) test(`a via already in a pad ${extra ? "does not cover a second new one" : "recreated by a reroute (new uuid) is not new"}`, async () => {
  const { project, ctx, seen } = await setup();
  const pad = '(pad "1" smd rect (at 0 0) (size 2 2) (layers "F.Cu") (net "GND"))';
  const via = (uuid: string, x = 0.2) => `(via (at ${x} 0) (size 0.4) (drill 0.2) (layers "F.Cu" "B.Cu") (net "GND") (uuid "${uuid}"))`;
  const board = `(kicad_pcb (footprint "X" (at 0 0) (property "Reference" "U1") ${pad}) ${via("old")})`;
  await writeFile(join(project.dir, "board.kicad_pcb"), board);
  const dir = await mkdtemp(join(tmpdir(), "via-reroute-")), candidate = join(dir, "candidate.kicad_pcb");
  await writeFile(candidate, `(kicad_pcb (footprint "X" (at 0 0) (property "Reference" "U1") ${pad}) ${extra ? `${via("old")} ${via("new", -0.3)}` : via("rerouted", 0.25)})`);
  if (extra) { await expect(adoptCandidate(await ctx(), { candidate, board: "board.kicad_pcb", reason: "extra" })).rejects.toThrow("1 new via(s) in solder pads"); expect(seen).toHaveLength(0); }
  else { await adoptCandidate(await ctx(), { candidate, board: "board.kicad_pcb", reason: "reroute" }); expect(seen).toHaveLength(1); }
});

test("a pad shape the via policy does not model, far from every via, does not stop adoption", async () => {
  const { project, ctx, seen } = await setup();
  const pads = '(pad "1" smd roundrect (at 0 0) (size 2 2) (roundrect_rratio 0) (chamfer_ratio 0.4) (chamfer bottom_right) (layers "F.Cu") (net "GND")) (pad "2" smd trapezoid (at 10 0) (size 2 2) (rect_delta 0 0.5) (layers "F.Cu") (net "GND")) (pad "3" smd custom (at 20 0) (size 0.2 0.2) (layers "F.Cu") (net "GND") (options (anchor circle)) (primitives (gr_curve (pts (xy 0 0) (xy 1 1) (xy 2 1) (xy 3 0)) (width 0.2))))';
  const board = `(kicad_pcb (footprint "X" (at 0 0) (property "Reference" "U1") ${pads}))`;
  await writeFile(join(project.dir, "board.kicad_pcb"), board);
  const dir = await mkdtemp(join(tmpdir(), "via-far-")), candidate = join(dir, "candidate.kicad_pcb");
  await writeFile(candidate, board.slice(0, -1) + ' (via (at 40 40) (size 0.6) (drill 0.3) (layers "F.Cu" "B.Cu") (net "GND") (uuid "new")))');
  await adoptCandidate(await ctx(), { candidate, board: "board.kicad_pcb", reason: "far via" });
  expect(seen).toHaveLength(1);
});

for (const added of ["filling", "capping"]) test(`adding ${added} to a partly processed via requires a new process decision`, async () => {
  const { project, ctx, seen } = await setup();
  const other = added === "filling" ? "capping" : "filling";
  const board = `(kicad_pcb (via (at 5 5) (size 0.6) (drill 0.3) (layers "F.Cu" "B.Cu") (net "GND") (uuid "same") (${other} yes) (${added} no)))`;
  await writeFile(join(project.dir, "board.kicad_pcb"), board);
  const candidate = join(await mkdtemp(join(tmpdir(), "via-process-")), "board.kicad_pcb");
  await writeFile(candidate, board.replace(`(${added} no)`, `(${added} yes)`));
  await expect(adoptCandidate(await ctx(), { candidate, board: "board.kicad_pcb", reason: "additional process" })).rejects.toThrow("filled/capped fabrication attributes");
  expect(seen).toHaveLength(0);
  expect(await readFile(join(project.dir, "board.kicad_pcb"), "utf8")).toBe(board);
  await mkdir(join(project.dir, ".fabdesk/board/requirements"), { recursive: true });
  await writeFile(join(project.dir, ".fabdesk/board/requirements/acceptance.json"), JSON.stringify({ manufacturing_rules: { filled_capped_vias: { allow: true, basis: "specified in supplier order" } } }));
  await adoptCandidate(await ctx(), { candidate, board: "board.kicad_pcb", reason: "recorded additional process" });
  expect(seen).toHaveLength(1);
});

test("shared adoption gate refuses a ledger, preserves whole-board behavior, and checks saved output with rollback", async () => {
  const segment = '(segment (start 1 2) (end 3 2) (width 0.2) (layer "F.Cu") (net "N"))';
  const terminals = [1, 3]
    .map(
      (x, i) =>
        `(footprint "pad" (at ${x} 2) (property "Reference" "U${i}") (pad "1" smd rect (at 0 0) (size 3 3) (layers "F.Cu") (net "N")))`,
    )
    .join("");
  const original = `(kicad_pcb ${terminals} ${segment})`,
    changed = original.replace("(start 1 2)", "(start 1 3)");
  const { project, ctx, seen, services } = await setup(async ({ target }) => {
    await writeFile(target, changed);
    await writeFile(target.replace(".kicad_pcb", ".kicad_pro"), '{"board":{"design_settings":{"rule_severities":{"hole_aspect_ratio":"error","copper_outside_board":"warning"}}},"schematic":{"bom_presets":[]}}');
    return result();
  });
  services.boardAdopt!.normalizeProject=async({board})=>{
    const path=board.replace('.kicad_pcb','.kicad_pro');
    const pro=JSON.parse(await readFile(path,'utf8'));
    pro.board ??= {}; pro.board.design_settings ??= {};
    pro.board.design_settings.rule_severities={hole_aspect_ratio:'error',copper_outside_board:'warning',...pro.board.design_settings.rule_severities};
    await writeFile(path,JSON.stringify(pro));
  };
  await writeFile(join(project.dir, "board.kicad_pcb"), original);
  const dir = await mkdtemp(join(tmpdir(), "contract-adopt-")),
    candidate = join(dir, "board.kicad_pcb");
  await mkdir(join(dir, "before"));
  await writeFile(join(dir, "before/board.kicad_pcb"), original);
  const ledger = {
    plan: { id: "test" },
    impact: {},
    applied: { swaps: [], adds: [], net_changes: [], symbols: 0 },
    scope: { version: 1, nets: [], repair_widths: { N: { width: 0.2, minimum: 0.2 } } },
  };
  await writeFile(join(dir, "edit.json"), JSON.stringify(ledger));
  await writeFile(candidate, changed);
  const { boardDigest } = await import("../../board-workflow/src/edit/native-cleanup");
  const proof = async (text: string) =>
    writeFile(
      join(dir, "proof.json"),
      JSON.stringify({
        board_sha256: boardDigest(text),
        native_evidence: { before: {}, after: {}, board_sha256: boardDigest(text) },
      }),
    );
  await proof(changed);
  await expect(
    adoptCandidate(await ctx(), { candidate, board: "board.kicad_pcb", reason: "any caller" }),
  ).rejects.toThrow("FAIL edit contract");
  expect(seen).toHaveLength(0);
  const pro = join(project.dir, "board.kicad_pro");
  await writeFile(pro, '{}');
  await writeFile(candidate, original);
  await proof(original);
  await writeFile(join(dir,"origin.json"),JSON.stringify({project:project.dir,files:await designFileHashes(project.dir)}));
  let savedError: ToolError | undefined;
  try { await adoptCandidate(await ctx(), { candidate, board: "board.kicad_pcb", reason: "saved mutation" }); }
  catch (e) { if (e instanceof ToolError) savedError = e; else throw e; }
  expect(savedError?.message).toContain("project was restored");
  expect(savedError?.message).not.toContain("Nothing was written");
  expect(savedError?.message).not.toContain("proof.json..");
  expect(savedError?.data?.["edit_contract"]).toMatchObject({pass:false});
  expect(await readFile(join(project.dir, "board.kicad_pcb"), "utf8")).toBe(original);
  expect(await readFile(pro, "utf8")).toBe('{}');
  await writeFile(
    join(dir, "edit.json"),
    JSON.stringify({
      ...ledger,
      plan: { id: "test", also_change: { nets: ["N"], reason: "required escape" } },
    }),
  );
  await proof(changed);
  const saved=await adoptCandidate(await ctx(), {candidate:await writeFile(candidate,changed).then(()=>candidate),board:"board.kicad_pcb",reason:"widened"});
  expect(saved.text).toContain("saved");
  expect(JSON.parse(await readFile(pro,"utf8")).board.design_settings.rule_severities.hole_aspect_ratio).toBe("error");
});

for (const nested of [false, true]) for (const staleProof of [false, true]) test(`fresh candidate DRC rejects new native leftovers with ${staleProof ? "stale" : "no"} proof${nested ? " in a subfolder" : ""}`, async () => {
  const {project,services,ctx,seen}=await setup();
  const original='(kicad_pcb (segment (start 0 0) (end 10 0) (width .2) (layer "F.Cu") (net "N") (uuid "old")))';
  const changed=original.slice(0,-1)+'(segment (start 20 0) (end 30 0) (width .2) (layer "F.Cu") (net "N") (uuid "new")))';
  const dir=await mkdtemp(join(tmpdir(), "adopt-native-fallback-")),candidate=join(dir,nested ? "hw/board.kicad_pcb" : "board.kicad_pcb");
  try {
    if (nested) { await mkdir(join(dir, "hw")); await mkdir(join(dir, "before/hw"),{recursive:true}); }
    await writeFile(join(project.dir, "board.kicad_pcb"),original);
    await mkdir(join(dir, "before"),{recursive:true});await writeFile(join(dir, "before",nested ? "hw/board.kicad_pcb" : "board.kicad_pcb"),original,
        );await writeFile(candidate,changed);
    await writeFile(join(dir, "edit.json"),JSON.stringify({plan:{id: "test" },impact:{},applied:{swaps:[],adds:[],net_changes:[]},scope:{version:1,nets:["N"],repair_widths:{N:{width: 0.2,minimum: 0.2}}},
          }),
        );
    if(staleProof)await writeFile(join(dir, "proof.json"),JSON.stringify({board_sha256:edit.boardDigest(original),native_evidence:{before:{},after:{},board_sha256:edit.boardDigest(original)},
            }),
          );
    const measured:string[]=[];
    services.kicad.runDrc=async(_cli,opts)=>{
      measured.push(opts.board);expect(opts.severity).toBe("all");expect(opts.refillZones).toBe(true);expect(opts.schematicParity).toBe(false);
      const text=await readFile(opts.board, "utf8");
      await writeFile(opts.outFile,JSON.stringify({violations:text.includes('(uuid "new")')?[{type: "track_dangling",severity: "warning",items:[{uuid: "new",description: "Track [N]" }],
                    },
                  ]:[],unconnected_items:[],
            }),
          );
      return {violations:[],unconnected:[],schematicParity:[],counts:{errors:0,warnings:0,unconnected:0},
          };
    };
    await expect(adoptCandidate(await ctx(),{candidate,board: "board.kicad_pcb",reason: "workspace result",
          }),
        ).rejects.toThrow("New KiCad dangling track or via");
    expect(measured).toContain(candidate);expect(seen).toHaveLength(0);expect(await readFile(join(project.dir, "board.kicad_pcb"), "utf8")).toBe(original);
  } finally {await rm(dir,{recursive:true,force:true});}
});

test("admission recovery cannot replace an already checked edit candidate",async()=>{
 const dir=await mkdtemp(join(tmpdir(), "contract-recovery-")), candidate=join(dir, "board.kicad_pcb");
 const original= "(kicad_pcb)",changed='(kicad_pcb (gr_line (start 0 0) (end 1 1) (layer "Edge.Cuts")))';
 const {project,ctx,seen}=await setup(undefined,async(_dir,replace)=>{await writeFile(candidate,changed);return replace();});
 await writeFile(join(project.dir, "board.kicad_pcb"),original);await writeFile(candidate,original);await mkdir(join(dir, "before"));
 await writeFile(join(dir, "before/board.kicad_pcb"),original);await writeFile(join(dir, "edit.json"),JSON.stringify({plan:{id: "p" },applied:{net_changes:[],swaps:[],adds:[],symbols:0},impact:{},scope:{version:1,nets:[]},
    }),
  );
 await writeFile(join(dir,"origin.json"),JSON.stringify({project:project.dir,files:await designFileHashes(project.dir)}));
  await expect(adoptCandidate(await ctx(),{candidate,board: "board.kicad_pcb",reason: "recheck" }),
  ).rejects.toThrow("changed while waiting");expect(seen).toHaveLength(0);
});

test("adoption refusal retains the complete suggestion in proof and structured MCP output",async()=>{
 const segments=Array.from({length:30},(_,i)=>`(segment (start ${i} 0) (end ${i} 1) (width 0.2) (layer "F.Cu") (net "N${i}"))`,
  );
 const before= `(kicad_pcb ${segments.join(" ")})`,after= `(kicad_pcb ${segments.map((s, i) => (i ? s.replace(`(end ${i} 1)`, `(end ${i} 2)`) : s)).join(" ")})`;
 const {project,ctx,seen}=await setup();await writeFile(join(project.dir, "board.kicad_pcb"),before);
 const dir=await mkdtemp(join(tmpdir(), "contract-details-")),candidate=join(dir, "board.kicad_pcb");await mkdir(join(dir, "before"));
 await writeFile(candidate,after);await writeFile(join(dir, "before/board.kicad_pcb"),before);
 await writeFile(join(dir, "edit.json"),JSON.stringify({plan:{id: "p",also_change:{nets:["N0"],reason: "retain earlier authorization" }},impact:{},applied:{net_changes:[],swaps:[],adds:[],symbols:0},scope:{version:1,nets:[]},
    }),
  );
 let refusal:ToolError|undefined;try{await adoptCandidate(await ctx(),{candidate,board: "board.kicad_pcb",reason: "details" });}catch(e){if(e instanceof ToolError)refusal=e;else throw e;}
 expect(refusal).toBeDefined();expect(refusal!.message.length).toBeLessThan(2500);
 const contract=refusal!.data!["edit_contract"] as edit.EditContractResult;
 expect(contract.suggested_also_change?.nets).toHaveLength(30);expect(contract.suggested_also_change?.nets).toContain("N0");
 const proof=JSON.parse(await readFile(join(dir, "proof.json"), "utf8"));expect(proof.pass).toBe(false);expect(proof.contract).toEqual(contract);
 const {errorResult}=await import("../src/adapters/mcp");expect(errorResult(refusal).structuredContent?.["edit_contract"]).toEqual(contract);
 expect(seen).toHaveLength(0);expect(await readFile(join(project.dir, "board.kicad_pcb"), "utf8")).toBe(before);
});

test("nested adoption reads exact native evidence from the discovered stage root", async () => {
  const {project,ctx,seen}=await setup();
  const original= "(kicad_pcb)";
  const changed='(kicad_pcb (segment (start 0 0) (end 1 0) (width .2) (layer "F.Cu") (net "N") (uuid "new")))';
  const dir=await mkdtemp(join(tmpdir(), "nested-native-proof-"));
  try {
    const candidate=join(dir, "hw/board.kicad_pcb");
    await mkdir(join(dir, "hw")); await mkdir(join(dir, "before/hw"),{recursive:true});
    await writeFile(join(project.dir, "board.kicad_pcb"),original);
    await writeFile(join(dir, "before/hw/board.kicad_pcb"),original); await writeFile(candidate,changed);
    await writeFile(join(dir, "edit.json"),JSON.stringify({plan:{id: "test" },impact:{},applied:{swaps:[],adds:[],net_changes:[]},scope:{version:1,nets:["N"],repair_widths:{}},
      }),
    );
    const digest=edit.boardDigest(changed);
    await writeFile(join(dir, "proof.json"),JSON.stringify({board_sha256:digest,native_evidence:{before:{},after:{violations:[{type: "track_dangling",severity: "warning",items:[{uuid: "new",description: "Track [N]" }],
              },
            ],
          },board_sha256:digest,
        },
      }),
    );
    await expect(adoptCandidate(await ctx(),{candidate,board: "board.kicad_pcb",reason: "nested proof" }),
    ).rejects.toThrow("New KiCad dangling track or via");
    expect(seen).toHaveLength(0);
    const proof=JSON.parse(await readFile(join(dir, "proof.json"), "utf8"));
    expect(proof.contract.violations).toContainEqual(expect.objectContaining({kind: "leftover",subject: "N" }),
    );
  } finally {await rm(dir,{recursive:true,force:true});}
});
for (const race of [false, true]) test(`native evidence copies baseline rules and rejects DRC races ${race}`, async () => {
  const {project,ctx,services,seen}=await setup();
  const dir=await mkdtemp(join(tmpdir(),'native-rules-')),candidate=join(dir,'board.kicad_pcb'),original='(kicad_pcb)';
  try {
    await writeFile(join(project.dir,'board.kicad_pcb'),original);
    await writeFile(join(project.dir,'board.kicad_pro'),'{"board":{"design_settings":{"rules":{"min_clearance":0.1}}}}');
    await writeFile(join(project.dir,'board.kicad_dru'),'native-rules');
    await mkdir(join(dir,'before'));await writeFile(join(dir,'before/board.kicad_pcb'),original);await writeFile(candidate,original);
    await writeFile(join(dir,'edit.json'),JSON.stringify({plan:{id:'x'},impact:{},applied:{net_changes:[],swaps:[],adds:[],symbols:0},scope:{version:1,nets:[]}}));
    await writeFile(join(dir,"origin.json"),JSON.stringify({project:project.dir,files:await designFileHashes(project.dir)}));
    let baseline=false;
    services.kicad.runDrc=async(_cli,opts)=>{
      if(opts.board.includes('edit-before-drc-')) {
        expect(await readFile(opts.board.replace('.kicad_pcb','.kicad_pro'),'utf8')).toBe('{"board":{"design_settings":{"rules":{"min_clearance":0.1}}}}');
        expect(await readFile(opts.board.replace('.kicad_pcb','.kicad_dru'),'utf8')).toBe('native-rules');baseline=true;
      }
      if(race && opts.board===candidate)await writeFile(candidate,original+'\n');
      await writeFile(opts.outFile,JSON.stringify({violations:[],unconnected_items:[]}));
      return {violations:[],unconnected:[],schematicParity:[],counts:{errors:0,warnings:0,unconnected:0}};
    };
    if(race){await expect(adoptCandidate(await ctx(),{candidate,board:'board.kicad_pcb',reason:'test'})).rejects.toThrow('Board changed during native DRC');expect(seen).toHaveLength(0);}
    else await adoptCandidate(await ctx(),{candidate,board:'board.kicad_pcb',reason:'test'});
    expect(baseline).toBe(true);
  }finally{await rm(dir,{recursive:true,force:true});}
});

test("adoption preflight names manufacturing and stale-source gates without writing", async () => {
 const {adoptionPreflight}=await import("../src/board-adopt");
 const {project,ctx,seen}=await setup();
 const board='(kicad_pcb (footprint "X" (at 0 0) (property "Reference" "U1") (pad "1" smd rect (at 0 0) (size 2 2) (layers "F.Cu") (net "GND"))))';
 await writeFile(join(project.dir,"board.kicad_pcb"),board);
 const dir=await mkdtemp(join(tmpdir(),"preflight-")),candidate=join(dir,"board.kicad_pcb");
 await writeFile(candidate,board.slice(0,-1)+'(via (at 0 0) (size .6) (drill .3) (layers "F.Cu" "B.Cu") (net "GND") (uuid "new")))');
 const input={candidate,board:"board.kicad_pcb",reason:"proof"};
 const proof=await adoptionPreflight(await ctx(),input);
 expect(proof.pass).toBe(false);expect(proof.findings.join(" ")).toContain("manufacturing_rules.via_in_pad");expect(seen).toHaveLength(0);
 expect(await readFile(join(project.dir,"board.kicad_pcb"),"utf8")).toBe(board);
 await writeFile(candidate,board);
 await writeFile(join(dir,"origin.json"),JSON.stringify({project:project.dir,files:{"board.kicad_pcb":"stale"}}));
 const stale=await adoptionPreflight(await ctx(),input);
 expect(stale.pass).toBe(false);expect(stale.findings.join(" ")).toContain("source-fresh");expect(seen).toHaveLength(0);
});

test("declared setup imports survive an IPC adopter that only carries board items",async()=>{
 const before='(kicad_pcb (general (thickness 1.6)) (setup (pad_to_mask_clearance 0) (stackup (layer "dielectric 1" (type "core") (epsilon_r 4)))))';
 const after=before.replace("thickness 1.6","thickness 1").replace("pad_to_mask_clearance 0","pad_to_mask_clearance .05").replace("epsilon_r 4","epsilon_r 4.5");
 const {project,ctx}=await setup();
 await writeFile(join(project.dir,"board.kicad_pcb"),before);
 const dir=await mkdtemp(join(tmpdir(),"setup-import-")),candidate=join(dir,"board.kicad_pcb");
 await writeFile(candidate,after);await mkdir(join(dir,"before"));await writeFile(join(dir,"before/board.kicad_pcb"),before);
 await writeFile(join(dir,"edit.json"),JSON.stringify({plan:{id:"setup",stack:{copper_source:"supplier.kicad_pcb",board_setup:{sections:["stackup","thickness","fabrication"],reason:"supplier requested"}}},scope:{version:1,nets:[]},applied:{swaps:[],adds:[],net_changes:[],stack:{source_nets:[]}},impact:{}}));
 await writeFile(join(dir,"origin.json"),JSON.stringify({project:project.dir,files:await designFileHashes(project.dir)}));
 await adoptCandidate(await ctx(),{candidate,board:"board.kicad_pcb",reason:"supplier"});
 const saved=await readFile(join(project.dir,"board.kicad_pcb"),"utf8");
 expect(saved).toContain("(thickness 1)");expect(saved).toContain("(pad_to_mask_clearance .05)");expect(saved).toContain("(epsilon_r 4.5)");
});
