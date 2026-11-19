import { test, expect } from "bun:test";
import { mkdtemp,writeFile,readFile,rm } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { edit } from "../src";

test("proof allowances extend the recorded plan with audit and reject effect changes",async()=>{
 const dir=await mkdtemp(join(tmpdir(),"allowance-"));
 try {
 const original={id:"cut",copper:{remove_items:["id"]}};
 await writeFile(join(dir,"edit.json"),JSON.stringify({plan:original}));
 const plan={...original,allow_narrower:{nets:["N"],reason:"measured tradeoff"},also_change:{nets:["X"],reason:"intentional draw"},allow_pair_change:{pairs:[["P","N"] as [string,string]],reason:"short connector"}};
 const updated=await edit.updateCandidateAllowances(dir,plan);
 expect(updated.plan).toEqual(plan);
 expect(updated.allowance_history).toHaveLength(3);
 expect(updated.allowance_history![0]).toMatchObject({field:"allow_narrower",reason:"measured tradeoff"});
 expect(Date.parse(updated.allowance_history![0]!.at)).not.toBeNaN();
 await edit.updateCandidateAllowances(dir,plan);
 expect(JSON.parse(await readFile(join(dir,"edit.json"),"utf8")).allowance_history).toHaveLength(3);
 const saved=await readFile(join(dir,"edit.json"),"utf8");
 await expect(edit.updateCandidateAllowances(dir,{...plan,copper:{remove_items:["other"]}})).rejects.toThrow("re-apply");
 expect(await readFile(join(dir,"edit.json"),"utf8")).toBe(saved);
 await expect(edit.updateCandidateAllowances(dir,plan,{forbid_choices:["allow_narrower"]})).rejects.toThrow("owner");
 } finally {await rm(dir,{recursive:true,force:true});}
});
