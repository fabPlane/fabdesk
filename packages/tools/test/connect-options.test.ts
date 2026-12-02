import { test, expect } from "bun:test";
import { optionArguments, suggestedSetting } from "../src/connect-options";
test("router option names and defaults come from its installed parser", () => {
 const accepted = {"grid-step":{default:0.1,nargs:null},"max-ripup":{default:5,nargs:null},"verbose":{default:false,nargs:0}};
 expect(optionArguments({"grid-step":0.025,verbose:true},accepted)).toEqual(["--grid-step","0.025","--verbose"]);
 expect(()=>optionArguments({"grid_size":0.05},accepted)).toThrow("Accepted: grid-step, max-ripup, verbose");
});
test("only router suggestions produce concrete retries",()=>{
 expect(suggestedSetting("For fine-pitch parts try a finer grid",{})).toEqual({"grid-step":0.05});
 expect(suggestedSetting("try a finer grid",{"grid-step":0.05})).toEqual({"grid-step":0.025});
 expect(suggestedSetting("failed",{})).toBeUndefined();
});
test('whole router suggestion survives',()=>{
 expect(suggestedSetting('For fine-pitch parts try a finer grid, e.g. --grid-step 0.05 --clearance 0.15 --track-width 0.15 (current: grid 0.1)',{})).toEqual({'grid-step':.05,clearance:.15,'track-width':.15});
});
