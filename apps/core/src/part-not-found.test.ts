import { expect, test } from "bun:test";
import { createFpPcbDesign } from "./fp-pcb-design";
import { KicadLibraryCatalog } from "./kicad-library-catalog";
import { mkdtemp, mkdir, rm, writeFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";

const symbolLibrary = (names: string[]) => `(kicad_symbol_lib
	(version 20241209)
	(generator "test")
${names.map((name) => `	(symbol "${name}"
		(property "Reference" "J" (at 0 0 0))
		(property "Value" "${name}" (at 0 0 0))
		(property "Description" "USB connector" (at 0 0 0))
		(symbol "${name}_1_1"
			(pin passive line (at 0 0 0) (length 2.54) (name "A" (effects (font (size 1 1)))) (number "1" (effects (font (size 1 1)))))
		)
	)`).join("\n")}
)
`;

test("an unknown part name is answered with the closest real names", async () => {
  const root = await mkdtemp(join(tmpdir(), "part-not-found-"));
  try {
    await mkdir(join(root, "footprints"));
    await writeFile(join(root, "Connector.kicad_sym"), symbolLibrary(["USB_C_Receptacle_PowerOnly_6P", "USB_C_Receptacle", "Screw_Terminal_01x02"]));
    const catalog = new KicadLibraryCatalog({ symbols: root, footprints: join(root, "footprints") });
    const design = createFpPcbDesign({ bridge: () => ({}) as never, sessions: {} as never, catalog });
    const miss = design.describePart("symbol", "Connector:USB_C_Receptacle_PowerOnly");
    await expect(miss).rejects.toMatchObject({ code: "not_found" });
    await expect(miss).rejects.toThrow(/was not found in the bundled KiCad libraries.*Closest: Connector:USB_C_Receptacle_PowerOnly_6P/);
  } finally {
    await rm(root, { recursive: true, force: true });
  }
});

test("no suggestion is invented when nothing is close", async () => {
  const root = await mkdtemp(join(tmpdir(), "part-not-found-"));
  try {
    await mkdir(join(root, "footprints"));
    await writeFile(join(root, "Connector.kicad_sym"), symbolLibrary(["Screw_Terminal_01x02"]));
    const catalog = new KicadLibraryCatalog({ symbols: root, footprints: join(root, "footprints") });
    const design = createFpPcbDesign({ bridge: () => ({}) as never, sessions: {} as never, catalog });
    const error = await design.describePart("symbol", "Nope:Qqqzzz").catch((e: Error) => e);
    expect((error as Error).message).toBe("symbol Nope:Qqqzzz was not found in the bundled KiCad libraries");
  } finally {
    await rm(root, { recursive: true, force: true });
  }
});

test("suggestions are limited, never need the design server, and a failed lookup keeps the plain error", async () => {
  const hit = (name: string) => ({ libId: `Lib:${name}`, nickname: "Lib", name, description: "" });
  const sessions = { withRetry: () => new Promise(() => {}) };
  const limits: number[] = [];
  const found = createFpPcbDesign({
    bridge: () => ({}) as never, sessions: sessions as never,
    catalog: { has: () => true, describe: async () => null, search: async (_k: string, _q: string, limit: number) => (limits.push(limit), ["A", "B", "C", "D"].map(hit).slice(0, limit)) } as never,
  });
  await expect(found.describePart("symbol", "Lib:X")).rejects.toThrow(/Closest: Lib:A, Lib:B, Lib:C$/);
  expect(limits).toEqual([3]);
  const broken = createFpPcbDesign({
    bridge: () => ({}) as never, sessions: sessions as never,
    catalog: { has: () => true, describe: async () => null, search: async () => { throw new Error("index failed"); } } as never,
  });
  await expect(broken.describePart("symbol", "Lib:X")).rejects.toThrow(/^symbol Lib:X was not found in the bundled KiCad libraries$/);
});
