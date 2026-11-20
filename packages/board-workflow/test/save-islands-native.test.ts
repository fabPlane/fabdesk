import { test, expect } from "bun:test";
import { readFile } from "node:fs/promises";
import { join } from "node:path";
import { evaluateSave, type SaveBundle, type SaveRuntime } from "../src/save/evaluate";
const cli = process.env.SAVE_NATIVE_CLI;
const runtime: SaveRuntime = {
  version: "native-test",
  measure: async (board, dir) => {
    const out = join(dir, "drc.json");
    const p = Bun.spawn(
      [cli!, "pcb", "drc", "--format", "json", "--units", "mm", "--refill-zones", "--save-board", "-o", out, board],
      { stdout: "ignore", stderr: "pipe" },
    );
    if ((await p.exited) !== 0) throw new Error(await new Response(p.stderr).text());
    return {...JSON.parse(await readFile(out, "utf8")),filledBoard:await readFile(board,"utf8")};
  },
};
const id = (n: number) => `00000000-0000-4000-8000-${String(n).padStart(12, "0")}`;
const segment = (n: number, x: number, end: number, net = "A", y = 10) =>
  `(segment (start ${x} ${y})(end ${end} ${y})(width 0.25)(layer "F.Cu")(net "${net}")(uuid "${id(n)}"))`;
function bundle(tracks: string): SaveBundle {
  const pads = ["A", "B"]
    .flatMap((net, j) =>
      [10, 20, 30].map(
        (x, i) =>
          `(footprint "test" (layer "F.Cu")(at ${x} ${10 + j * 20})(uuid "${id(100 + j * 10 + i)}")(property "Reference" "${net}${i}" (at 0 -2)(layer "F.SilkS"))(pad "1" smd circle (at 0 0)(size 1.5 1.5)(layers "F.Cu")(net "${net}")(uuid "${id(200 + j * 10 + i)}")))`,
      ),
    )
    .join("\n");
  return {
    pcb: "board.kicad_pcb",
    files: {
      "board.kicad_pcb": `(kicad_pcb (version 20260101)(generator "pcbnew")(general (thickness 1.6))(layers (0 "F.Cu" signal)(31 "B.Cu" signal)(44 "Edge.Cuts" user)) ${pads} ${tracks} (gr_rect (start 0 0)(end 40 40)(stroke (width 0.05)(type default))(fill none)(layer "Edge.Cuts")(uuid "${id(999)}")))`,
      "board.kicad_pro": JSON.stringify({
        board: { design_settings: { rule_severities: { track_dangling: "warning" } } },
      }),
    },
  };
}
test.skipIf(!cli)(
  "native pad islands survive partial routing; splits and unrelated islands fail without request nets",
  async () => {
    const other = segment(2, 10, 20, "B", 30) + segment(3, 20, 30, "B", 30);
    const saved = bundle(segment(1, 10, 20) + other),
      policy = { sourceFresh: true, requestedNets: [] };
    const initial = await evaluateSave(saved, saved, policy, runtime);
    expect(initial.verdict).toBe("saveable-unfinished");
    const partial = await evaluateSave(
      bundle(segment(1, 10, 20) + segment(4, 20, 25) + other),
      saved,
      { ...policy, previousToFinish: initial.toFinish },
      runtime,
    );
    expect(partial.verdict).toBe("saveable-unfinished");
    expect(partial.unfinishedCount).toBe(initial.unfinishedCount);
    expect(partial.toFinish[0]?.padPartition).toEqual(initial.toFinish[0]!.padPartition!);
    const split = await evaluateSave(
      bundle(other),
      saved,
      { ...policy, previousToFinish: initial.toFinish },
      runtime,
    );
    expect(split.verdict).toBe("not-saveable");
    const swapped = await evaluateSave(bundle(segment(5, 20, 30) + other), saved, policy, runtime);
    expect(swapped.verdict).toBe("not-saveable");
    const unrelated = await evaluateSave(
      bundle(segment(1, 10, 20) + segment(2, 10, 20, "B", 30)),
      saved,
      policy,
      runtime,
    );
    expect(unrelated.verdict).toBe("not-saveable");
    const finished = await evaluateSave(
      bundle(segment(1, 10, 20) + segment(5, 20, 30) + other),
      saved,
      policy,
      runtime,
    );
    expect(finished.verdict).toBe("saveable");
  },
  60000,
);

test.skipIf(!cli)("floating copper and joining it are progress on pad partitions",async()=>{
  const other=segment(2,10,20,"B",30)+segment(3,20,30,"B",30);
  const saved=bundle(segment(1,10,20)+other), policy={sourceFresh:true,requestedNets:[]};
  const initial=await evaluateSave(saved,saved,policy,runtime);
  const floating=bundle(segment(1,10,20)+segment(4,24,26)+other);
  const f=await evaluateSave(floating,saved,{...policy,previousToFinish:initial.toFinish},runtime);
  expect(f.verdict).toBe("saveable-unfinished");
  expect(f.unfinishedCount).toBe(initial.unfinishedCount+1);
  expect(f.toFinish[0]?.padPartition).toEqual(initial.toFinish[0]!.padPartition!);
  const joined=await evaluateSave(bundle(segment(1,10,20)+segment(4,24,26)+segment(5,20,24)+other),floating,{...policy,previousToFinish:f.toFinish},runtime);
  expect(joined.verdict).toBe("saveable-unfinished");
},60000);

test.skipIf(!cli)("KiCad saved pours certify pad connectivity on an open net",async()=>{
 const base=bundle("");
 const t=base.files[base.pcb]!;
 const zone=`(zone (net "A")(layer "F.Cu")(uuid "${id(900)}")(hatch edge 0.5)(connect_pads (clearance 0.2))(min_thickness 0.2)(fill yes (thermal_gap 0.3)(thermal_bridge_width 0.3))(polygon (pts (xy 8 8)(xy 22 8)(xy 22 12)(xy 8 12))))`;
 const saved={...base,files:{...base.files,[base.pcb]:t.replace(/\)\s*$/,zone+")")}};
 const policy={sourceFresh:true,requestedNets:[]};
 const initial=await evaluateSave(saved,saved,policy,runtime);
 const a=initial.toFinish.find(f=>f.padPartition?.net==="A");
 expect(a?.padPartition?.islands).toEqual([["A0/1/0","A1/1/0"],["A2/1/0"]]);
 const changed={...saved,files:{...saved.files,[base.pcb]:saved.files[base.pcb]+"\n"}};
 expect((await evaluateSave(changed,saved,{...policy,previousToFinish:initial.toFinish},runtime)).verdict).toBe("saveable-unfinished");
},60000);

test.skipIf(!cli)('complete saved net is one certified pad island; floating copper does not split its pads',async()=>{
 const tracks=segment(1,10,20)+segment(2,20,30)+segment(3,10,20,'B',30)+segment(4,20,30,'B',30);
 const saved=bundle(tracks);
 const candidate=bundle(tracks+segment(5,12,13,'A',15));
 const e=await evaluateSave(candidate,saved,{sourceFresh:true,requestedNets:[]},runtime);
 expect(e.verdict).toBe('saveable-unfinished');expect(e.unfinishedCount).toBe(1);
 expect(e.toFinish[0]?.padPartition?.islands).toHaveLength(1);
 expect(e.rules.find(r=>r.id==='open-connections')?.reason).toBeUndefined();
});
