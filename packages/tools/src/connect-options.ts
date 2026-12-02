/** Discover the installed KRT parser without starting a route. No vendored option table. */
import { mkdir, readFile, writeFile } from "node:fs/promises";
import { join } from "node:path";
import { layout } from "@fabdesk/board-workflow";
import type { z } from "zod/v4";
import type { RouterOptions } from "./candidate-copper";
export type Options = z.infer<typeof RouterOptions>;
type Argument = {default: unknown; nargs: unknown; choices?: unknown[]; const?: unknown};
export const ENV_OPTIONS = ["KICAD_RIP_PREEXISTING", "KICAD_RECONCILE_RIP_ESCALATION", "KICAD_FINALIZE_RIP"];
export function optionArguments(options: Options, accepted: Record<string,Argument>): string[] {
 const args: string[] = [];
 for (const [key,value] of Object.entries(options)) {
  const spec = accepted[key];
  if (!spec) throw new Error(`Unknown router option ${key}. Accepted: ${Object.keys(accepted).sort().join(", ")}`);
  if (spec.nargs === 0) {
   if (value !== true && value !== false) throw new Error(`${key} takes a boolean`);
   if (value === (spec.const ?? true)) args.push("--"+key);
   else if (value !== spec.default) throw new Error(`${key}: false cannot be expressed by this CLI flag`);
  } else {
   const values = Array.isArray(value) ? value : [value];
   if (spec.choices && values.some(v=>!spec.choices!.includes(v))) throw new Error(`${key}: accepted values ${spec.choices.join(", ")}`);
   args.push("--"+key,...values.map(String));
  }
 }
 return args;
}
const probe = `import argparse, json, runpy, sys, os, ast
script = sys.argv[1]
sys.path.insert(0, os.path.dirname(script))
def inspect(parser, *args, **kwargs):
    result = {}
    for action in parser._actions:
        for flag in action.option_strings:
            if flag.startswith('--') and flag != '--help':
                result[flag[2:]] = dict(default=action.default, nargs=action.nargs, choices=list(action.choices) if action.choices is not None else None, const=action.const)
    tree = ast.parse(open(script).read())
    for node in ast.walk(tree):
        if isinstance(node, ast.Call) and isinstance(node.func, ast.Attribute) and node.func.attr == 'get' and len(node.args) > 1:
            key = node.args[0]
            if isinstance(key, ast.Constant) and str(key.value).startswith('KICAD_') and isinstance(node.args[1], ast.Constant):
                result[str(key.value)] = dict(default=node.args[1].value, nargs=None)
    print('CONNECT_OPTIONS:'  + json.dumps(result, default=str))
    raise SystemExit(0)
argparse.ArgumentParser.parse_args = inspect
argparse.ArgumentParser.parse_known_args = inspect
sys.argv = [script, '--help']
runpy.run_path(script, run_name='__main__')
`;
export async function applyConnectOptions(host: layout.LayoutHost, plan: layout.KrtPlan, options: Options, out: string) {

 const ready = await layout.engineReady(host,"krt");
 if (!ready.path) throw new Error(ready.why ?? "KRT unavailable");
 const k = layout.krtPaths(ready.path);
 await mkdir(out,{recursive:true});
 const script=join(out,"inspect-options.py"), log=join(out,"options.log");
 await writeFile(script,probe);
 const result=await host.spawn([...k.python,script,layout.krtRouterScript(k,plan.stages[0]?.tool ?? "route")],{cwd:k.plugins,log,timeoutMs:30000,...(host.signal ? {signal:host.signal} : {})});
 const line=(await readFile(log,"utf8")).split("\n").find(l=>l.startsWith("CONNECT_OPTIONS:"));
 if (result.code !== 0 || !line) throw new Error(`Cannot inspect installed KRT arguments; see ${log}`);
 const accepted=JSON.parse(line.slice("CONNECT_OPTIONS:".length)) as Record<string,Argument>;
 const cli=Object.fromEntries(Object.entries(options).filter(([key])=>!ENV_OPTIONS.includes(key)));
 // Include supported environment switches in the accepted-name error.
 for (const key of Object.keys(options)) if (!(key in accepted) && !ENV_OPTIONS.includes(key)) throw new Error(`Unknown router option ${key}. Accepted: ${[...Object.keys(accepted),...ENV_OPTIONS].sort().join(", ")}`);
 plan.connect_options=optionArguments(cli,accepted);
 plan.connect_option_names=Object.keys(cli).map(k=>"--"+k);
 for (const st of plan.stages) {
  st.env={...st.env};
  for(const key of ENV_OPTIONS) if(options[key] !== undefined) {
   const v=options[key];
   if(![true,false,0,1,"0","1"].includes(v as string)) throw new Error(`${key} accepts 0 or 1`);
   st.env[key]=v===true||v===1||v==="1" ? "1" : "0";
  }
 }
 await writeFile(join(out,"option-defaults.json"),JSON.stringify(accepted,null,2));
}
export function suggestedSetting(words: string, options: Options): Options | undefined {
 const full: Options = {};
 for(const match of words.matchAll(/--([a-z][\w-]*)[ \t]+(-?\d+(?:\.\d+)?|[a-z][\w-]*)/gi)) full[match[1]!] = Number.isFinite(Number(match[2])) ? Number(match[2]) : match[2]!;
 if(Object.keys(full).length) return full;
 if (/try a finer grid/i.test(words)) return {"grid-step": Number(/--grid-step\s+([\d.]+)/.exec(words)?.[1] ?? Number(options["grid-step"] ?? 0.1)/2)};
 if (/increase.*(?:max.iterations|iteration limit)/i.test(words)) return {"max-iterations":Number(options["max-iterations"] ?? 100000)*2};
 return undefined;
}
