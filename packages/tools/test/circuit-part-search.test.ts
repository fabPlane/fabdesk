/** circuit_search_parts: a search that names no kind shows symbols and footprints, so neither name has to be guessed. */
import { describe, expect, test } from "bun:test";
import { createRegistry } from "../src";
import { contextFactory, mockServices, tempProject } from "./mock-services";

async function search(args: object, failing?: "symbol" | "footprint" | "both") {
  const project = await tempProject("part-search");
  const registry = createRegistry();
  const base = mockServices([project]);
  const down = async () => {
    throw new Error("library server down");
  };
  const services = mockServices([project], {
    design: {
      ...base.design,
      ...(failing === "symbol" || failing === "both" ? { searchSymbols: down } : {}),
      ...(failing === "footprint" || failing === "both" ? { searchFootprints: down } : {}),
    },
  });
  const factory = contextFactory(services, project);
  return registry.invoke("circuit_search_parts", args, (ref) =>
    factory({ def: registry.get("circuit_search_parts")!, projectRef: ref, signal: new AbortController().signal, progress: () => {} }));
}

describe("circuit_search_parts", () => {
  test("without kind it returns both symbols and footprints, each marked", async () => {
    const out = await search({ query: "resistor" });
    expect(out.text).toContain('Symbols matching "resistor"');
    expect(out.text).toContain("Device:R");
    expect(out.text).toContain('Footprints matching "resistor"');
    expect(out.text).toContain("Resistor_SMD:R_0402_1005Metric");
    expect(out.json).toMatchObject({
      kind: null,
      hits: [
        { kind: "symbol", libId: "Device:R" },
        { kind: "footprint", libId: "Resistor_SMD:R_0402_1005Metric" },
      ],
    });
  });

  test("an explicit kind searches only that kind", async () => {
    const out = await search({ query: "resistor", kind: "symbol" });
    expect(out.text).toContain("Device:R");
    expect(out.text).not.toContain("Footprints matching");
    expect(out.json).toMatchObject({ kind: "symbol", hits: [{ libId: "Device:R" }] });
    expect((out.json as { hits: Array<Record<string, unknown>> }).hits[0]).not.toHaveProperty("kind");
  });

  test("one side failing does not hide the other", async () => {
    const out = await search({ query: "resistor" }, "symbol");
    expect(out.isError).toBeFalsy();
    expect(out.text).toContain("Resistor_SMD:R_0402_1005Metric");
    expect(out.text).toContain("The symbol search failed: library server down");
    expect(out.json).toMatchObject({ failed: [{ kind: "symbol", error: "library server down" }] });
  });

  test("both sides failing is an error", async () => {
    await expect(search({ query: "resistor" }, "both")).rejects.toThrow("library server down");
  });
});
