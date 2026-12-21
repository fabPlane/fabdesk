/** Migration is based on the embedded flow spec, not the already migrated top-level spec. */
import { readFile, writeFile, readdir } from "node:fs/promises";
import { join, relative, resolve } from "node:path";
import { locateProject } from "../files";
import { parseBoard } from "../board";
import { readOnboardRecord } from "../onboard";
import { childLists, removeSpans } from "../sexpr";
import { footprintSpans } from "./text";
import { fixedRegex } from "./spec";
import type { FlowState } from "./flow";
import type { OperationOverrides } from "../project-inputs";

export async function configureFlowInputs(
  st: FlowState,
  projectDir: string,
  overrides: OperationOverrides = {},
) {
  const saved = parseBoard(await readFile((await locateProject(projectDir)).pcb, "utf8"));
  const native = new Set([...saved.footprints.values()].filter((f) => f.locked).map((f) => f.ref));
  if (!st.spec.projectInputs) {
    const prior = await readOnboardRecord(projectDir);
    const generated = !!prior && st.spec.fixed === fixedRegex(prior.fixed);
    const obsolete = new Set(generated ? prior!.fixed.filter((ref) => !native.has(ref)) : []);
    const unknown = new Set<string>();
    const dirs = [st.ws, st.spec.base].filter((d) => {
      const r = relative(join(projectDir, ".fabdesk"), resolve(d));
      return r !== "" && !r.startsWith("..");
    });
    for (const dir of new Set(dirs))
      for (const file of await readdir(dir, { recursive: true }).catch(() => [] as string[])) {
        if (!file.endsWith(".kicad_pcb")) continue;
        const path = join(dir, file),
          text = await readFile(path, "utf8"),
          board = parseBoard(text),
          spans = footprintSpans(text);
        const remove = [];
        for (const fp of board.footprints.values())
          if (fp.locked && !native.has(fp.ref)) {
            if (obsolete.has(fp.ref)) {
              const count=remove.length;
              const span = spans.get(fp.ref);
              if (span)
                remove.push(
                  ...childLists(text, { start: span[0], end: span[1] }).filter((s) =>
                    /^\(locked\s+yes\s*\)$/.test(text.slice(s.start, s.end)),
                  ),
                );
              if(remove.length===count) unknown.add(fp.ref);
            } else unknown.add(fp.ref);
          }
        if (remove.length) await writeFile(path, removeSpans(text, remove));
      }
    if (generated) st.spec.fixed = fixedRegex([...native]);
    else
      st.inputNotices = [
        ...(st.inputNotices ?? []),
        "Preserved fixed pattern: its origin is unclear.",
      ];
    st.inputUnclearLocks = [...unknown];
    if (unknown.size)
      st.inputNotices = [
        ...(st.inputNotices ?? []),
        `Preserved locks whose origin is unclear: ${[...unknown].sort().join(", ")}.`,
      ];
    st.spec.projectInputs = 1;
  }
  if (overrides.fixed !== undefined && st.inputOverrides?.fixed) {
    const obsolete = new Set(
      st.inputOverrides.fixed.filter(
        (ref) =>
          !native.has(ref) &&
          !overrides.fixed!.includes(ref) &&
          !st.inputUnclearLocks?.includes(ref),
      ),
    );
    for (const file of await readdir(st.ws, { recursive: true }))
      if (file.endsWith(".kicad_pcb")) {
        const path = join(st.ws, file),
          text = await readFile(path, "utf8"),
          spans = footprintSpans(text);
        const remove = [...obsolete].flatMap((ref) => {
          const span = spans.get(ref);
          return span
            ? childLists(text, { start: span[0], end: span[1] }).filter((s) =>
                /^\(locked\s+yes\s*\)$/.test(text.slice(s.start, s.end)),
              )
            : [];
        });
        if (remove.length) await writeFile(path, removeSpans(text, remove));
      }
  }
  st.inputOverrides = { ...st.inputOverrides, ...overrides };
  if (overrides.fixed !== undefined) st.spec.fixed = fixedRegex(overrides.fixed);
  await writeFile(join(st.ws, "flow.json"), JSON.stringify(st, null, 1) + "\n");
}
