import {test,expect} from "bun:test";
import {mkdtemp,mkdir,readFile,writeFile} from "node:fs/promises";
import {tmpdir} from "node:os";
import {join} from "node:path";
import {cachedScore} from "../src/lastmile/score-cache";
import type {Scored} from "../src/lastmile/bench";

for(const during of [false,true]) for(const pcb of ["a.kicad_pcb","boards/a.kicad_pcb"]) test(`score cache tracks ${pcb} rules; change during scoring ${during}`,async()=>{
 const dir=await mkdtemp(join(tmpdir(),"score-rules-"));
 await mkdir(join(dir,"boards"));
 await writeFile(join(dir,"edit.json"),JSON.stringify({plan:{id:"rules"}}));
 await writeFile(join(dir,pcb),"(kicad_pcb)");
 const rules=join(dir,pcb.replace(".kicad_pcb",".kicad_dru"));
 await writeFile(rules,"rule one");
 let calls=0;
 const score=()=>cachedScore(dir,pcb,"model",false,async()=>{
  calls++;
  const observed=await readFile(rules,"utf8");
  if(during && calls===1) await writeFile(rules,"rule two");
  return {observed} as unknown as Scored;
 });
 expect(await score()).toMatchObject({observed:"rule one"});
 if(!during) await writeFile(rules,"rule two");
 expect(await score()).toMatchObject({observed:"rule two"});
 expect(calls).toBe(2);
 await score();expect(calls).toBe(2);
});
