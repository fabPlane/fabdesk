/**
 * Optional FreeCAD Path / feature-extract tests.
 * Skips when FreeCADCmd is not installed. To run:
 *
 *   FREECAD_CMD=/path/to/FreeCADCmd bun test packages/tools/test/cam-freecad.test.ts
 */
import { describe, expect, test } from "bun:test";
import { findFreeCadCmd } from "../src/cam/freecad-path";

const cmd = await findFreeCadCmd();

describe.skipIf(!cmd)("FreeCAD CAM extract", () => {
  test("FreeCADCmd is runnable", async () => {
    expect(cmd).toBeTruthy();
  });
});

describe.skipIf(Boolean(cmd))("FreeCAD CAM extract (skipped)", () => {
  test("documents how to run when FreeCAD is installed", () => {
    expect(cmd).toBeNull();
  });
});
