import { describe, expect, test } from "bun:test";
import { packagedKicadEnv } from "./packaged-kicad";

describe("packagedKicadEnv", () => {
  test("lets the core choose the KiCad layout", () => {
    expect(packagedKicadEnv("/App/Contents/Resources")).toEqual({
      FABDESK_RESOURCES: "/App/Contents/Resources",
    });
  });
});
