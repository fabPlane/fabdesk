# 3-axis CAM

An interesting feature we picked up from comments on X: from a mechanical part in the project
(enclosure lid, bracket, heat sink, motor mount), the agent plans 3-axis milling, picks cutters and
speeds/feeds, writes G-code for the user's controller, shows a toolpath preview per operation, and
writes a setup sheet — then regenerates when the part changes.

G-code is a project file for the operator to **verify on the machine before running**. fabPlane does
not stream programs to a controller.

## Tools

`load_toolset {"toolset":"cam"}` (alias `milling`):

| tool | what |
| --- | --- |
| `cam_plan` | Feature recognition, operation plan, cutter + speeds/feeds. Asks for missing controller / stock / workholding and stores `cam/profile.json`. |
| `cam_generate` | Write `.nc` (GRBL, LinuxCNC, or Fanuc-style), preview SVG/PNG, setup sheet. Regenerates when the part is stale. |
| `cam_preview` | Per-operation 3D toolpath (feed vs rapid) for the CAD / 3D tabs. |
| `cam_setup_sheet` | Markdown + PDF: stock, workholding, work zero, tools, feeds, cycle time. |

## Files

```
cam/profile.json          reusable machine / stock / workholding
cam/tools.json            editable cutter library (defaults written on first use)
cam/jobs/<part>/
  job.json                hashes, stale flag, sanity
  plan.json               operations
  <part>.nc               G-code
  preview.svg / .png
  setup.md / .pdf
  toolpaths.json          lines for the desktop preview
```

## Engine

The built-in 3-axis planner (TypeScript) is always used: face, pocket zigzag, slot, peck drill or
helical bore, outer contour with tabs. When FreeCAD is available, `cad_python` / `FreeCADCmd` can
extract holes and the bounding box from the live model (`packages/tools/src/cam/freecad-path.ts`).
FreeCAD's Path workbench is optional; missing FreeCAD does not fail planning.

## Tests without FreeCAD

```sh
bun test packages/tools/test/cam.test.ts packages/ui/src/board/ToolpathPreview.test.ts
```

With a FreeCAD command on `PATH` (or `FREECAD_CMD`):

```sh
FREECAD_CMD=/path/to/FreeCADCmd bun test packages/tools/test/cam-freecad.test.ts
```

`cam-freecad.test.ts` skips cleanly when FreeCAD is not installed.

## Desktop

The CAD tab and the 3D tab show a per-operation toolpath overlay (blue feed, orange rapid) when
`cam/jobs/*/toolpaths.json` exists. Stale G-code is labelled after a part edit.

## Safety

Every `.nc` file and setup sheet starts with:

`VERIFY THIS PROGRAM ON THE MACHINE BEFORE RUNNING. fabPlane does not stream G-code to a controller.`
