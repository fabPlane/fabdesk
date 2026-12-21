import { existsSync } from "node:fs";
import { describe, expect, test } from "bun:test";
import { mkdir, mkdtemp, readFile, rm, writeFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { createV2Registry, ToolError, type BoardAdoptResult, type CoreServices } from "../src";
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
  const def = createV2Registry().get("job_control")!;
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
    expect(r.text).toContain("removed trace 10; added trace 14; changed none");
    expect(r.text).toStartWith("Saved board.kicad_pcb");
    expect(r.text).toContain("Undo: board_revision");
    expect(r.clean).toBe(true);
    expect(r.data.checkpointId).toMatch(/^task-/);
  });

  for (const [name, runDrc, headline] of [
    ["only open connections", async () => ({ violations: [], unconnected: [], schematicParity: [], raw: {}, counts: { errors: 0, warnings: 0, unconnected: 3 } }), "KiCad DRC of the saved board: 0 errors, 3 unconnected, 0 warnings"],
    ["a DRC that could not run", async () => { throw new Error("kicad-cli unavailable"); }, "KiCad DRC of the saved board did not run: kicad-cli unavailable"],
  ] as const) test(`saves and reports ${name} on the saved board`, async () => {
    const { project, ctx, services } = await setup();
    await writeFile(join(project.dir, "board.kicad_pcb"), "(kicad_pcb saved)");
    const candidate = join(await mkdtemp(join(tmpdir(), "cand-")), "c.kicad_pcb");
    await writeFile(candidate, "(kicad_pcb candidate)");
    services.kicad.runDrc = runDrc as never;
    const r = await adoptCandidate(await ctx(), {candidate,board:"board.kicad_pcb",reason:"test"});
    expect(r.text).toContain(headline);
  });

  test("reports the saved board's DRC errors instead of the candidate score", async () => {
    const { project, ctx, services } = await setup();
    await writeFile(join(project.dir, "board.kicad_pcb"), "(kicad_pcb saved)");
    const candidate = join(await mkdtemp(join(tmpdir(), "cand-")), "c.kicad_pcb");
    await writeFile(candidate, "(kicad_pcb candidate)");
    let options: any;
    services.kicad.runDrc = async (_cli, opts) => { options = opts; return { violations: [], unconnected: [], schematicParity: [], raw: {}, counts: { errors: 85, warnings: 1, unconnected: 2 } }; };
    const r = await adoptCandidate(await ctx(), {candidate,board:"board.kicad_pcb",reason:"test"});
    expect(r.text).toContain("KiCad DRC of the saved board: 85 errors, 2 unconnected, 1 warnings");
    expect(options.refillZones).toBe(false);
  });

  test("a saved-board check that cannot run keeps the save and does not replace earlier evidence", async () => {
    const { project, ctx, services } = await setup();
    await writeFile(join(project.dir, "board.kicad_pcb"), "(kicad_pcb)");
    await mkdir(join(project.dir, "reports"), { recursive: true });
    await writeFile(join(project.dir, "reports/drc.json"), "previous measurement");
    const candidate = join(await mkdtemp(join(tmpdir(), "cand-")), "c.kicad_pcb");
    await writeFile(candidate, "(kicad_pcb)");
    services.kicad.runDrc = async () => { throw Error("native check unavailable"); };
    const r = await adoptCandidate(await ctx(), {candidate,board:"board.kicad_pcb",reason:"test"});
    expect(r.data.canonicalDrc.status).toBe("unavailable");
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
    expect(r.text).toContain("Stackup written from the candidate");
    // Isolate a library-only stale change from the already adopted stackup.
    await writeFile(join(project.dir, "board.kicad_pcb"), stack("4.5"));
    // the project's library footprint moved on since the candidate: refused, nothing written
    await writeFile(join(project.dir, "Parts.pretty/FIT_P2.kicad_mod"), "someone else's hole");
    await expect(adoptCandidate(await ctx(), { candidate, board: "board.kicad_pcb", reason: "hole" })).rejects.toThrow(/Parts.pretty\/FIT_P2.kicad_mod changed in the project/);
  });

  test("a board in a subfolder: its edited sheet goes back beside it, not to the project root", async () => {
    const { project, ctx } = await setup();
    await mkdir(join(project.dir, "hw"), { recursive: true });
    await writeFile(join(project.dir, "hw", "panel.kicad_pcb"), "(kicad_pcb)");
    await writeFile(join(project.dir, "hw", "panel.kicad_sch"), "original sheet");
    const dir = await mkdtemp(join(tmpdir(), "cand-"));
    const candidate = join(dir, "c.kicad_pcb");
    await writeFile(candidate, "(kicad_pcb edited)");
    await writeFile(join(dir, "panel.kicad_sch"), "edited sheet");
    await writeFile(join(dir, "origin.json"), JSON.stringify({ project: project.dir, files: await designFileHashes(project.dir, { pcb: "hw/panel.kicad_pcb" }) }));
    const r = await adoptCandidate(await ctx(), { candidate, board: "hw/panel.kicad_pcb", reason: "edit" });
    expect(r.data.designFiles).toEqual([join("hw", "panel.kicad_sch")]);
    expect(await readFile(join(project.dir, "hw", "panel.kicad_sch"), "utf8")).toBe("edited sheet");
    expect(existsSync(join(project.dir, "panel.kicad_sch"))).toBe(false);
  });

  test("a board two folders deep in a mirrored candidate: origin.json at its root still guards adoption", async () => {
    const { project, ctx } = await setup();
    await mkdir(join(project.dir, "hw", "a"), { recursive: true });
    await writeFile(join(project.dir, "hw", "a", "panel.kicad_pcb"), "(kicad_pcb)");
    await writeFile(join(project.dir, "hw", "a", "panel.kicad_sch"), "original sheet");
    const root = await mkdtemp(join(tmpdir(), "cand-"));
    await mkdir(join(root, "hw", "a"), { recursive: true });
    const candidate = join(root, "hw", "a", "panel.kicad_pcb");
    await writeFile(candidate, "(kicad_pcb edited)");
    await writeFile(join(root, "hw", "a", "panel.kicad_sch"), "edited sheet");
    await writeFile(join(root, "origin.json"), JSON.stringify({ project: project.dir, files: await designFileHashes(project.dir) }));
    // the project's sheet moved on since the candidate was computed: refused
    await writeFile(join(project.dir, "hw", "a", "panel.kicad_sch"), "someone else's sheet");
    await expect(adoptCandidate(await ctx(), { candidate, board: "hw/a/panel.kicad_pcb", reason: "edit" })).rejects.toThrow(/changed in the project since/);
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
    expect(r.text).toContain("the PCB bridge's KiCad cannot open this board (it needs KiCad 10.99 or later, file format 20261025), so no live KiCad session holds it; written as one KiCad commit with kicad-cli");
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
    expect(r.text).toContain("Written as a file, not as a KiCad commit");
    expect(r.text).toContain("cannot open this board: it needs KiCad 10.99 or later");
    expect(r.text).toContain("removed trace 1; added via 1; changed none");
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
    await writeFile(join(project.dir,'board.kicad_pro'),JSON.stringify(ex('someone|else|a|b')));
    await expect(adoptCandidate(await ctx(),{candidate,board:'board.kicad_pcb',reason:'edit'})).rejects.toThrow(/changed in the project since/);
  });});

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

test('legacy receipt extras cannot save retired files; native extras still save',async()=>{
 const {project,ctx}=await setup(async({target,candidate})=>{await writeFile(target,await readFile(candidate));return result();});
 await writeFile(join(project.dir,'board.kicad_pcb'),'(kicad_pcb)');
 const cand=await mkdtemp(join(tmpdir(),'legacy-receipt-'));
 try{
 const retired=['.fabdesk/board/requirements/acceptance.json','.fabdesk/board/onboard.json','.fabdesk/board/onboard-confirmed.json'];
 const extra:Record<string,string|null>={};
 for(const file of [...retired,'Parts.pretty/item.kicad_mod']){
  await mkdir(join(project.dir,file,'..'),{recursive:true});await mkdir(join(cand,file,'..'),{recursive:true});
  await writeFile(join(project.dir,file),'{}');await writeFile(join(cand,file),'{"legacy-candidate":true}');
  extra[file]=await Bun.CryptoHasher.hash('sha256','{}','hex');
 }
 extra['.fabdesk/board/requirements/../onboard.json']=extra['.fabdesk/board/onboard.json']!;
 await writeFile(join(cand,'board.kicad_pcb'),'(kicad_pcb)');
 await writeFile(join(cand,'origin.json'),JSON.stringify({project:project.dir,files:await designFileHashes(project.dir),extra}));
 await writeFile(join(project.dir,'Parts.pretty/item.kicad_mod'),'newer work');
 await expect(adoptCandidate(await ctx(),{candidate:join(cand,'board.kicad_pcb'),board:'board.kicad_pcb',reason:'legacy receipt'})).rejects.toThrow('changed in the project');
 await writeFile(join(project.dir,'Parts.pretty/item.kicad_mod'),'{}');
 const saved=await adoptCandidate(await ctx(),{candidate:join(cand,'board.kicad_pcb'),board:'board.kicad_pcb',reason:'legacy receipt'});
 for(const file of retired){expect(await readFile(join(project.dir,file),'utf8')).toBe('{}');expect(saved.text).toContain(file);}
 expect(await readFile(join(project.dir,'Parts.pretty/item.kicad_mod'),'utf8')).toContain('legacy-candidate');
 }finally{await rm(cand,{recursive:true,force:true});}
});

// The base belongs to this candidate, and advances only after its own successful save.
test("a candidate's own save rebases its board, sheets, KiCad project rewrite, extras and exclusions", async () => {
  const { cleanPlan } = await import('@fabdesk/board-workflow');
  let saves = 0;
  const { project, ctx } = await setup(async ({ target, candidate }) => {
    await writeFile(target, (await readFile(candidate, 'utf8')) + '\n; KiCad saved');
    const pro = target.replace('.kicad_pcb', '.kicad_pro');
    const json = JSON.parse(await readFile(pro, 'utf8'));
    json.kicadSave = ++saves;
    await writeFile(pro, JSON.stringify(json));
    return result();
  });
  await writeFile(join(project.dir, 'board.kicad_pcb'), '(kicad_pcb original)');
  await writeFile(join(project.dir, 'board.kicad_sch'), 'original sheet');
  const pro = (key: string) => JSON.stringify({board:{design_settings:{drc_exclusions:[[key, 'intentional']]}}});
  await writeFile(join(project.dir, 'board.kicad_pro'), pro('old'));
  const base = { project: project.dir, files: await designFileHashes(project.dir), extra: {'metadata.json': null},
    exclusions: { file: 'board.kicad_pro', sha256: await sha(edit.exclusionsText(edit.readDrcExclusions(pro('old')))) }, custom: {keep: true} };
  const dirs = ['first', 'second'].map(n => join(project.dir, '.fabdesk/board/edits', n));
  for (const dir of dirs) {
    await mkdir(join(dir, 'before'), {recursive:true});
    await writeFile(join(dir, 'before/board.kicad_pcb'), '(kicad_pcb original)');
    await writeFile(join(dir, 'board.kicad_pcb'), '(kicad_pcb edited)');
    await writeFile(join(dir, 'board.kicad_sch'), 'edited sheet');
    await writeFile(join(dir, 'board.kicad_pro'), pro('new'));
    await writeFile(join(dir, 'metadata.json'), 'edited extra');
    await writeFile(join(dir, 'origin.json'), JSON.stringify(base));
  }
  const first = dirs[0]!, second = dirs[1]!;
  const save = (dir: string) => adoptCandidate(awaitCtx, { candidate: join(dir, 'board.kicad_pcb'), board: 'board.kicad_pcb', reason: 'repeat save' });
  const awaitCtx = await ctx();
  await save(first);
  const origin = JSON.parse(await readFile(join(first, 'origin.json'), 'utf8'));
  expect(origin.files['board.kicad_pcb']).toBe(await sha(await readFile(join(project.dir, 'board.kicad_pcb'), 'utf8')));
  expect(origin.files['board.kicad_pro']).toBe(await sha(await readFile(join(project.dir, 'board.kicad_pro'), 'utf8')));
  expect(origin.files['board.kicad_sch']).toBe(await sha('edited sheet'));
  expect(origin.extra['metadata.json']).toBe(await sha('edited extra'));
  expect(origin.exclusions.sha256).toBe(await sha(edit.exclusionsText(edit.readDrcExclusions(await readFile(join(project.dir, 'board.kicad_pro'), 'utf8')))));
  expect(origin.custom).toEqual(base.custom);
  expect(origin.project).toBe(project.dir);
  const plan = await cleanPlan(project.dir);
  expect(plan.kept.some(i => i.path.endsWith('/first'))).toBe(true);
  expect(plan.remove.some(i => i.path.endsWith('/second'))).toBe(true);
  await expect(save(second)).rejects.toThrow('newer work');
  expect(await readFile(join(second, 'origin.json'), 'utf8')).toBe(JSON.stringify(base));
  await writeFile(join(first, 'board.kicad_pcb'), '(kicad_pcb edited again)');
  await writeFile(join(first, 'board.kicad_sch'), 'sheet edited again');
  await writeFile(join(first, 'metadata.json'), 'extra edited again');
  await writeFile(join(first, 'board.kicad_pro'), pro('newer'));
  const savedAgain = await save(first);
  expect(savedAgain.data.replacedNewer).toEqual([]);
  expect(savedAgain.text).not.toContain('newer work');
  expect(saves).toBe(2);
  expect(await readFile(join(project.dir, 'board.kicad_sch'), 'utf8')).toBe('sheet edited again');
  expect(await readFile(join(project.dir, 'metadata.json'), 'utf8')).toBe('extra edited again');
  await writeFile(join(project.dir, 'board.kicad_pcb'), '(kicad_pcb edited in KiCad)');
  await expect(save(first)).rejects.toThrow('board.kicad_pcb changed in the project');
});

test("a receipt that cannot be rewritten after a successful save is reported, not thrown", async () => {
  const { chmod } = await import("node:fs/promises");
  let lock = "";
  const { project, ctx } = await setup(async ({ target, candidate }) => {
    await writeFile(target, await readFile(candidate, "utf8"));
    await chmod(lock, 0o555);
    return result();
  });
  await writeFile(join(project.dir, "board.kicad_pcb"), "(kicad_pcb original)");
  lock = join(project.dir, ".fabdesk/board/edits", "ro");
  await mkdir(join(lock, "before"), { recursive: true });
  await writeFile(join(lock, "before/board.kicad_pcb"), "(kicad_pcb original)");
  await writeFile(join(lock, "board.kicad_pcb"), "(kicad_pcb edited)");
  const base = { project: project.dir, files: await designFileHashes(project.dir) };
  await writeFile(join(lock, "origin.json"), JSON.stringify(base));
  try {
    const saved = await adoptCandidate(await ctx(), { candidate: join(lock, "board.kicad_pcb"), board: "board.kicad_pcb", reason: "receipt write fails" });
    expect(await readFile(join(project.dir, "board.kicad_pcb"), "utf8")).toBe("(kicad_pcb edited)");
    expect(saved.text).toContain("was not updated");
    expect(await readFile(join(lock, "origin.json"), "utf8")).toBe(JSON.stringify(base));
  } finally {
    await chmod(lock, 0o755);
  }
});

test('a failed save restores project files without moving the candidate base', async () => {
  const { project, ctx } = await setup(async ({target}) => {
    await writeFile(target, '(kicad_pcb partial)');
    await writeFile(target.replace('.kicad_pcb', '.kicad_pro'), '{"partial":true}');
    throw new Error('save interrupted');
  });
  await writeFile(join(project.dir, 'board.kicad_pcb'), '(kicad_pcb original)');
  await writeFile(join(project.dir, 'board.kicad_pro'), '{}');
  const dir = await mkdtemp(join(tmpdir(), 'failed-base-'));
  try {
    await writeFile(join(dir, 'board.kicad_pcb'), '(kicad_pcb edited)');
    const origin = JSON.stringify({project:project.dir, files:await designFileHashes(project.dir), custom:'keep'});
    await writeFile(join(dir, 'origin.json'), origin);
    await expect(adoptCandidate(await ctx(), {candidate:join(dir, 'board.kicad_pcb'), board:'board.kicad_pcb', reason:'fail'})).rejects.toThrow('The project was restored');
    expect(await readFile(join(dir, 'origin.json'), 'utf8')).toBe(origin);
    expect(await readFile(join(project.dir, 'board.kicad_pcb'), 'utf8')).toBe('(kicad_pcb original)');
    expect(await readFile(join(project.dir, 'board.kicad_pro'), 'utf8')).toBe('{}');
  } finally { await rm(dir, {recursive:true, force:true}); }
});

for (const nested of [false, true]) test(`saves an edit candidate with its ledger one folder above${nested ? " in a subfolder" : ""}`, async () => {
  const { project, ctx, seen } = await setup();
  const dir = await mkdtemp(join(tmpdir(), "nested-adopt-"));
  const candidate = join(dir, nested ? "hw/board.kicad_pcb" : "board.kicad_pcb");
  await mkdir(join(dir, "before/hw"), { recursive: true });
  if (nested) await mkdir(join(dir, "hw"));
  await writeFile(join(project.dir, "board.kicad_pcb"), "(kicad_pcb)");
  await writeFile(join(dir, "before", nested ? "hw/board.kicad_pcb" : "board.kicad_pcb"), "(kicad_pcb)");
  await writeFile(candidate, "(kicad_pcb edited)");
  await writeFile(join(dir, "edit.json"), JSON.stringify({ plan: { id: "test" }, impact: {}, applied: { swaps: [], adds: [], net_changes: [] }, scope: { version: 1, nets: [] } }));
  const saved = await adoptCandidate(await ctx(), { candidate, board: "board.kicad_pcb", reason: "workspace result" });
  expect(saved.text).toStartWith("Saved");
  expect(seen).toHaveLength(1);
});

test("a mirrored candidate advances the origin at its root after each save", async () => {
  const { project, ctx } = await setup(async ({target, candidate}) => {
    await writeFile(target, (await readFile(candidate, "utf8")) + "\n; KiCad saved");
    await writeFile(target.replace(".kicad_pcb", ".kicad_pro"), '{"kicadSaved":true}');
    return result();
  });
  const board = "hw/a/panel.kicad_pcb";
  await mkdir(join(project.dir, "hw/a"), {recursive:true});
  await writeFile(join(project.dir, board), "(kicad_pcb original)");
  await writeFile(join(project.dir, "hw/a/panel.kicad_sch"), "sheet original");
  const root = await mkdtemp(join(tmpdir(), "mirrored-base-"));
  try {
    await mkdir(join(root, "hw/a"), {recursive:true});
    const candidate = join(root, board);
    await writeFile(candidate, "(kicad_pcb edited)");
    await writeFile(join(root, "hw/a/panel.kicad_sch"), "sheet edited");
    await writeFile(join(root, "origin.json"), JSON.stringify({project:project.dir, files:await designFileHashes(project.dir, { pcb: board }), marker:1}));
    await adoptCandidate(await ctx(), {candidate, board, reason:"first"});
    const base = JSON.parse(await readFile(join(root, "origin.json"), "utf8"));
    expect(base.files[board]).toBe(await sha(await readFile(join(project.dir, board), "utf8")));
    expect(base.files["hw/a/panel.kicad_sch"]).toBe(await sha("sheet edited"));
    expect(base.files["hw/a/panel.kicad_pro"]).toBe(await sha('{"kicadSaved":true}'));
    expect(base.marker).toBe(1);
    await writeFile(candidate, "(kicad_pcb edited again)");
    const saved = await adoptCandidate(await ctx(), {candidate, board, reason:"second"});
    expect(saved.data.replacedNewer).toEqual([]);
    expect(saved.text).not.toContain("newer work");
  } finally { await rm(root, {recursive:true, force:true}); }
});

test('a saved board still gets a save reply when detailed readback cannot be parsed',async()=>{
 const {project,ctx}=await setup(async ({target})=>{await writeFile(target,'malformed readback');return result();});
 await writeFile(join(project.dir,'board.kicad_pcb'),'(kicad_pcb)');
 const candidate=join(await mkdtemp(join(tmpdir(),'reply-parse-')),'board.kicad_pcb');
 await writeFile(candidate,'(kicad_pcb)');
 const r=await adoptCandidate(await ctx(),{candidate,board:'board.kicad_pcb',reason:'test reply failure'});
 expect(r.text).toStartWith('Saved board.kicad_pcb');
 expect(r.text).toContain('KiCad lock details unavailable:');
 expect(r.data.locks).toBeNull();
 expect(r.text.split('\n').filter(l=>l.includes('Saved-board part details unavailable'))).toHaveLength(1);
 expect(r.text).toContain('changed footprint 1');
});


test("saved board reports the finding behind a parity-only error count",async()=>{
 const {project,ctx,services}=await setup();
 await writeFile(join(project.dir,"board.kicad_pcb"),"(kicad_pcb)");
 const candidate=join(await mkdtemp(join(tmpdir(),"parity-save-")),"c.kicad_pcb");
 await writeFile(candidate,"(kicad_pcb)");
 services.kicad.runDrc=async()=>({violations:[],unconnected:[],schematicParity:[{rule:"missing_footprint",description:"Footprint R1 missing",severity:"error",items:[],coordinates:[],layers:[],nets:[],objectIds:[],affectedGeometry:[],signature:"missing_footprint"}],counts:{errors:1,warnings:0,unconnected:0},raw:{}});
 const r=await adoptCandidate(await ctx(),{candidate,board:"board.kicad_pcb",reason:"test parity"});
 expect(r.text).toContain("1 errors");
 expect(r.text).toContain("missing_footprint: Footprint R1 missing");
 expect(r.data.canonicalDrc.report).toHaveProperty("schematicParity");
});
