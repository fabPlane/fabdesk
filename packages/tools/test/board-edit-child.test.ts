/**
 * board_edit with a host that runs heavy compute in a child process (`services.runChild`): impact/apply/proof go to the
 * child, repair stays here between apply and proof, an EditStop from the child is a decision for the agent.
 */
import { describe, expect, spyOn, test } from "bun:test";
import { ChildTaskError, type EditChildInput } from "../src/child-tasks";
import { runEditOutOfCore } from "../src/tools/board-edit";
import * as lastmile from "../src/tools/board-lastmile-actions";
import { governor } from "../src/resources";
import { ToolError } from "../src/registry";

const ctx = (run: (task: string, input: unknown) => Promise<unknown>) =>
  ({ services: { runChild: (t: string, i: unknown) => run(t, i) }, progress: () => {}, signal: new AbortController().signal }) as never;

describe("board_edit out of the core", () => {
  test("full: apply then proof run in the child, with the candidate from apply; nothing cut means no repair", async () => {
    const calls: EditChildInput[] = [];
    const run = async (task: string, input: unknown) => {
      expect(task).toBe("edit");
      expect([...governor().running.values()].map((j) => j.label)).toContain("coordinated change");
      const i = input as EditChildInput;
      calls.push(i);
      if (i.mode === "apply") return { stage: "apply", verdict: "PASS apply", stop: false, phases: { impact: 1, apply: 2 }, candidate: { dir: "/p/.fabdesk/board/edits/x", pcb: "/p/.fabdesk/board/edits/x/board.kicad_pcb", origin: "o" }, repair: { available: false, routeAgain: [] } };
      return { stage: "proof", verdict: "PASS no new failure", stop: false, phases: { proof: 3 }, candidate: { dir: i.candidate, pcb: `${i.candidate}/board.kicad_pcb` } };
    };
    const r = await runEditOutOfCore(ctx(run), { projectDir: "/p", plan: { id: "x" }, mode: "full" }, { path: "/usr/bin/kicad-cli", version: "10" });
    expect(calls.map((c) => c.mode)).toEqual(["apply", "proof"]);
    expect(calls[1]!.afterRepair).toBeUndefined();
    expect(calls[1]!.candidate).toBe("/p/.fabdesk/board/edits/x");
    expect(calls[0]!.kicadCli).toBe("/usr/bin/kicad-cli");
    expect(r.stage).toBe("proof");
    expect([...governor().running.values()].map((j) => j.label)).not.toContain("board_edit");
    expect(r.phases).toEqual({ impact: 1, apply: 2, proof: 3 });
    expect(r.repair).toEqual({ available: true, routeAgain: [] });
  });

  test("impact and proof are one child call; a STOP at apply ends the run; EditStop becomes a precondition", async () => {
    const modes: string[] = [];
    const stopAtApply = async (_t: string, i: unknown) => {
      modes.push((i as EditChildInput).mode);
      return { stage: "apply", verdict: "STOP: fixed part in the way", stop: true, phases: {} };
    };
    const r = await runEditOutOfCore(ctx(stopAtApply), { projectDir: "/p", plan: { id: "x" }, mode: "full" }, null);
    expect(modes).toEqual(["apply"]);
    expect(r.stop).toBe(true);
    const stop = async () => {
      throw new ChildTaskError("FAIL proof: no candidate for plan x", "EditStop");
    };
    await expect(runEditOutOfCore(ctx(stop), { projectDir: "/p", plan: { id: "x" }, mode: "proof" }, null)).rejects.toBeInstanceOf(ToolError);
    const missing = async () => {
      throw new ChildTaskError("no such file", "Error", "ENOENT");
    };
    const err = await runEditOutOfCore(ctx(missing), { projectDir: "/p", plan: { id: "x" }, mode: "impact" }, null).catch((e) => e);
    expect(err).not.toBeInstanceOf(ToolError); // a system error code is not a ToolError code
    const notFound = async () => {
      throw new ChildTaskError("no board", "ToolError", "not_found");
    };
    const nf = await runEditOutOfCore(ctx(notFound), { projectDir: "/p", plan: { id: "x" }, mode: "impact" }, null).catch((e) => e);
    expect(nf).toBeInstanceOf(ToolError);
    expect((nf as ToolError).code).toBe("not_found");
    expect([...governor().running.values()].map((j) => j.label)).not.toContain("board_edit");
  });
});


test("child proof receives evidence that the parent ran repair", async () => {
  const repair = spyOn(lastmile, 'repairEditCandidate').mockResolvedValue({note:'repair ran'});
  const calls: EditChildInput[] = [];
  try {
    await runEditOutOfCore(ctx(async (_task, input) => {
      const i = input as EditChildInput;
      calls.push(i);
      if (i.mode === 'apply') return { stage:'apply',stop:false,phases:{},candidate:{dir:'/p/candidate',pcb:'/p/candidate/board.kicad_pcb'},repair:{routeAgain:['SIG']} };
      return {stage:'proof',stop:false,phases:{}};
    }), {projectDir:'/p',plan:{id:'repair-context'},mode:'full'}, null);
    expect(repair).toHaveBeenCalledTimes(1);
    expect(calls[0]!.afterRepair).toBeUndefined();
    expect(calls[1]!.afterRepair).toBe(true);
  } finally {repair.mockRestore();}
});

test("new-candidate copper runs between child apply and proof outside the compute reservation", async () => {
  for (const mode of ["full", "apply"] as const) {
    const order: string[] = [];
    const candidate = {dir:"/p/candidate",pcb:"/p/candidate/board.kicad_pcb",origin:"/p/candidate/origin.json"};
    const result = await runEditOutOfCore(ctx(async (_task, input) => {
      const stage = (input as EditChildInput).mode;
      order.push(stage);
      return {stage,stop:false,phases:{},candidate,repair:{routeAgain:[]}};
    }), {projectDir:"/p",plan:{id:"inline"},mode}, null, async created => {
      expect(created).toEqual(candidate);
      expect([...governor().running.values()].map(j => j.label)).not.toContain("board_edit");
      order.push("copper");
    });
    expect(order).toEqual(mode === "full" ? ["apply","copper","proof"] : ["apply","copper"]);
    expect(result.stage).toBe(mode === "full" ? "proof" : "apply");
  }
});

test("an edit stopped before creating a candidate never runs copper", async () => {
  let copperCalls=0;
  const result=await runEditOutOfCore(ctx(async()=>({stage:"impact",stop:true,phases:{}})),
    {projectDir:"/p",plan:{id:"stopped"},mode:"full"},null,async()=>{copperCalls++;});
  expect(result.stop).toBe(true);
  expect(copperCalls).toBe(0);
});


test("full explicit copper runs after repair and before child proof", async () => {
  const order:string[]=[];
  const repair=spyOn(lastmile,"repairEditCandidate").mockImplementation(async()=>{
    order.push("repair");
    return {note:"rip applied"};
  });
  try {
    await runEditOutOfCore(ctx(async(_task,input)=>{
      const stage=(input as EditChildInput).mode;
      order.push(stage);
      return {stage,stop:false,phases:{},candidate:{dir:"/p/candidate",pcb:"/p/candidate/board.kicad_pcb"},repair:{routeAgain:["SIG"]}};
    }),{projectDir:"/p",plan:{id:"repair-then-explicit"},mode:"full"},null,async()=>{
      expect([...governor().running.values()].map(j=>j.label)).not.toContain("board_edit");
      order.push("copper");
    });
    expect(order).toEqual(["apply","repair","copper","proof"]);
  } finally { repair.mockRestore(); }
});
