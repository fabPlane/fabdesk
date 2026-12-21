import { test, expect } from "bun:test";
import { mkdtemp, readFile, rm, writeFile } from "node:fs/promises";
import { join } from "node:path";
import { tmpdir } from "node:os";
import { runMutationTransaction } from "../src/mutation-kernel";
import type { ProjectHandle } from "../src/registry";

const initial = "(kicad_sch (version 20231120))";
async function fixture(fn: (project: ProjectHandle) => Promise<void>) {
  const root = await mkdtemp(join(tmpdir(), "fabdesk-crash-"));
  try {
    const dir = join(root, "source");
    await Bun.write(join(dir, "board.kicad_sch"), initial);
    await fn({ dir, id: "test", name: "test", workspaceDir: join(root, "ws") } as ProjectHandle);
  } finally {
    await rm(root, { recursive: true, force: true });
  }
}
for (const phase of ["before", "partial", "staged"])
  test(
    "SIGKILL and retry during " + phase,
    () =>
      fixture(async (project) => {
        const args = {
          project,
          operation: "test",
          idempotencyKey: "operation",
          normalizedArgs: {},
        };
        const child = Bun.spawn(
          [
            process.execPath,
            "-e",
            `
 import {runMutationTransaction} from ${JSON.stringify(join(import.meta.dir, "../src/mutation-kernel.ts"))};
 const die=()=>process.kill(process.pid,"SIGKILL");
 const args=${JSON.stringify(args)};
 await runMutationTransaction({...args,onBeforeCommit:die,apply:async()=>{
   if ("${phase}"==="before") die();
   await Bun.write(args.project.dir+"/board.kicad_sch",${JSON.stringify(initial + " ")});
   if ("${phase}"==="partial") die();
   return {original:true};
 }});
 `,
          ],
          { stderr: "inherit" },
        );
        await child.exited;
        expect(child.signalCode).toBe("SIGKILL");
        let calls = 0;
        const retry = runMutationTransaction({
          ...args,
          apply: async () => {
            calls++;
            return { original: false };
          },
        });
        if (phase === "partial")
          await expect(retry).rejects.toMatchObject({ data: { code: "mutation_needs_recovery" } });
        else {
          const r = await retry;
          expect(r.replayed).toBe(phase === "staged");
          expect(r.result.original).toBe(phase === "staged");
        }
        expect(calls).toBe(phase === "before" ? 1 : 0);
      }),
    15000,
  );

test("failed edit leaves external changes, new files and competing library writes intact", () =>
  fixture(async (project) => {
    const f = (path: string) => join(project.dir, path);
    await expect(
      runMutationTransaction({
        project,
        operation: "test",
        normalizedArgs: {},
        apply: async (_, mark) => {
          await writeFile(f("sym-lib-table"), "registered");
          await mark("sym-lib-table");
          await writeFile(f("sym-lib-table"), "another editor");
          await writeFile(f("other.kicad_sch"), initial);
          await writeFile(f("board.kicad_sch"), initial + " ");
          throw new Error("conflict");
        },
      }),
    ).rejects.toMatchObject({ data: { code: "mutation_needs_recovery" } });
    expect(await readFile(f("sym-lib-table"), "utf8")).toBe("another editor");
    expect(await readFile(f("other.kicad_sch"), "utf8")).toBe(initial);
    expect(await readFile(f("board.kicad_sch"), "utf8")).toBe(initial + " ");
  }));

test(
  "two processes cannot enter the same project's writer concurrently",
  () =>
    fixture(async (project) => {
      const args = { project, operation: "test", normalizedArgs: {}, idempotencyKey: "child" };
      const child = Bun.spawn(
        [
          process.execPath,
          "-e",
          `
    import { runMutationTransaction } from ${JSON.stringify(join(import.meta.dir, "../src/mutation-kernel.ts"))};
    await runMutationTransaction({... ${JSON.stringify(args)},apply:async()=>{
      console.log("locked");
      await Bun.sleep(30000);
    }});
  `,
        ],
        { stdout: "pipe", stderr: "inherit" },
      );
      try {
        const line = await child.stdout.getReader().read();
        expect(new TextDecoder().decode(line.value)).toContain("locked");
        await expect(
          runMutationTransaction({ ...args, idempotencyKey: "parent", apply: async () => true }),
        ).rejects.toThrow("Another writer");
      } finally {
        child.kill("SIGKILL");
        await child.exited;
      }
      expect((await runMutationTransaction({ ...args, apply: async () => true })).result).toBe(
        true,
      );
    }),
  15000,
);
