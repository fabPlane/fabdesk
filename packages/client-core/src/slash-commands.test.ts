import { describe, expect, test } from "bun:test";
import { expandSlashCommand, isFinishItCommand, slashSuggestions } from "./slash-commands";

describe("slash commands", () => {
  test("/parts expands into an off-board parts instruction", () => {
    const out = expandSlashCommand("/parts add a NEMA 17 and an OLED")!;
    expect(out).toContain("project.parts.json");
    expect(out).toContain("board_export");
    expect(out).toContain("Request: add a NEMA 17 and an OLED");
  });

  test("/shopping-list expands into a shopping-tools instruction with the request", () => {
    const out = expandSlashCommand("/shopping-list move all passives to LCSC")!;
    expect(out).toContain("board_export");
    expect(out).toContain("project.parts.json");
    expect(out).toContain("Request: move all passives to LCSC");
    const bare = expandSlashCommand("  /shopping-list  ")!;
    expect(bare).toContain("BOM / shopping list status");
    expect(expandSlashCommand("/shopping-list\nline two")).toContain("Request: line two");
  });

  test("other text is left alone", () => {
    expect(expandSlashCommand("please /shopping-list")).toBeNull();
    expect(expandSlashCommand("/unknown thing")).toBeNull();
    expect(expandSlashCommand("/shopping-listing")).toBeNull();
    expect(expandSlashCommand("")).toBeNull();
  });

  test("suggestions while typing the command name", () => {
    expect(slashSuggestions("/sh").map((c) => c.name)).toEqual(["shopping-list"]);
    expect(slashSuggestions("/").map((c) => c.name)).toEqual(["parts", "shopping-list", "finish-it"]);
    expect(slashSuggestions("/pa").map((c) => c.name)).toEqual(["parts"]);
    expect(slashSuggestions("/shopping-list x")).toEqual([]);
    expect(slashSuggestions("hello")).toEqual([]);
    expect(slashSuggestions("/fin").map((c) => c.name)).toEqual(["finish-it"]);
  });
});

describe("finish-it command", () => {
  test("is intercepted instead of expanded into a prompt", () => {
    expect(isFinishItCommand("/finish-it")).toBe(true);
    expect(isFinishItCommand("  /finish-it please  ")).toBe(true);
    expect(isFinishItCommand("/finish-item")).toBe(false);
    expect(expandSlashCommand("/finish-it")).toBeNull();
  });
});
