/**
 * Optional FreeCAD Path (CAM) workbench.
 * When FreeCADCmd is on PATH (or FREECAD_CMD is set), feature extract and a Path post can run.
 * Tests that need FreeCAD skip when it is not installed — see docs/fab-cam.md.
 */
import { spawn } from "node:child_process";
import { access } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { writeFile } from "node:fs/promises";
import type { CadPythonResult, CadService } from "../services";
import { recognizeFromStep } from "./features";
import type { CamSolid } from "./types";

export function freecadCmd(): string | null {
  return process.env["FREECAD_CMD"] || process.env["FREECADCMD"] || null;
}

export async function findFreeCadCmd(): Promise<string | null> {
  const explicit = freecadCmd();
  if (explicit) {
    try {
      await access(explicit);
      return explicit;
    } catch {
      return null;
    }
  }
  for (const name of ["FreeCADCmd", "freecadcmd", "FreeCADCmd.exe"]) {
    const found = await which(name);
    if (found) return found;
  }
  return null;
}

async function which(name: string): Promise<string | null> {
  const path = process.env["PATH"] ?? "";
  const parts = path.split(process.platform === "win32" ? ";" : ":");
  for (const dir of parts) {
    const candidate = join(dir, name);
    try {
      await access(candidate);
      return candidate;
    } catch {
      /* next */
    }
  }
  return null;
}

const EXTRACT_PY = `
import json, sys
try:
    import FreeCAD
    import Part
except Exception as e:
    print(json.dumps({"ok": False, "error": "FreeCAD import failed: %s" % e}))
    sys.exit(0)
step = sys.argv[1]
shape = Part.Shape()
shape.read(step)
box = shape.BoundBox
holes = []
i = 1
for face in shape.Faces:
    surf = face.Surface
    name = type(surf).__name__
    if name in ("Cylinder", "GeomCylinder"):
        c = surf.Center
        holes.append({
            "id": "H%d" % i,
            "x": c.x, "y": c.y, "zTop": box.ZMax,
            "diameterMm": float(surf.Radius) * 2,
            "depthMm": float(box.ZMax - box.ZMin),
            "through": True,
        })
        i += 1
out = {
    "ok": True,
    "id": "freecad-part",
    "name": "FreeCAD part",
    "source": "freecad",
    "envelope": {
        "xmin": box.XMin, "xmax": box.XMax,
        "ymin": box.YMin, "ymax": box.YMax,
        "zmin": box.ZMin, "zmax": box.ZMax,
    },
    "topZ": box.ZMax,
    "holes": holes,
    "pockets": [],
    "slots": [],
    "outerProfile": {
        "closed": True,
        "points": [
            [box.XMin, box.YMin], [box.XMax, box.YMin],
            [box.XMax, box.YMax], [box.XMin, box.YMax],
        ],
    },
}
print(json.dumps(out))
`;

export async function extractSolidWithFreeCad(stepPath: string): Promise<CamSolid | null> {
  const cmd = await findFreeCadCmd();
  if (!cmd) return null;
  const script = join(tmpdir(), `fabdesk-cam-extract-${process.pid}.py`);
  await writeFile(script, EXTRACT_PY, "utf8");
  const text = await runCmd(cmd, ["-c", `exec(open(${JSON.stringify(script)}).read())`, stepPath], 30_000);
  if (!text) return null;
  const line = text.trim().split("\n").filter((l) => l.startsWith("{")).at(-1);
  if (!line) return null;
  try {
    const json = JSON.parse(line) as { ok?: boolean } & CamSolid;
    return json.ok ? json : null;
  } catch {
    return null;
  }
}

/** Prefer the live project session; fall back to reading an exported STEP with FreeCADCmd. */
export async function extractSolidViaCad(
  cad: CadService | undefined,
  projectDir: string,
  objectName?: string,
): Promise<CamSolid | null> {
  if (!cad) return null;
  const name = objectName ?? "None";
  const code = `
import json
doc = App.ActiveDocument
obj = doc.getObject(${JSON.stringify(objectName ?? "")}) if ${JSON.stringify(objectName ?? "")} else None
if obj is None:
    for o in doc.Objects:
        if hasattr(o, "Shape") and getattr(o, "Visibility", True):
            obj = o
            break
if obj is None or not hasattr(obj, "Shape"):
    print(json.dumps({"ok": False, "error": "no shape"}))
else:
    box = obj.Shape.BoundBox
    holes = []
    i = 1
    for face in obj.Shape.Faces:
        surf = face.Surface
        if type(surf).__name__ in ("Cylinder", "GeomCylinder"):
            c = surf.Center
            holes.append({"id": "H%d" % i, "x": float(c.x), "y": float(c.y), "zTop": float(box.ZMax),
                          "diameterMm": float(surf.Radius)*2, "depthMm": float(box.ZMax-box.ZMin), "through": True})
            i += 1
    print(json.dumps({"ok": True, "id": obj.Name, "name": obj.Label, "source": "freecad",
        "envelope": {"xmin": float(box.XMin), "xmax": float(box.XMax), "ymin": float(box.YMin), "ymax": float(box.YMax), "zmin": float(box.ZMin), "zmax": float(box.ZMax)},
        "topZ": float(box.ZMax), "holes": holes, "pockets": [], "slots": [],
        "outerProfile": {"closed": True, "points": [[float(box.XMin), float(box.YMin)], [float(box.XMax), float(box.YMin)], [float(box.XMax), float(box.YMax)], [float(box.XMin), float(box.YMax)]]}}))
`;
  void name;
  let result: CadPythonResult;
  try {
    result = await cad.python(projectDir, code, "exec");
  } catch {
    return null;
  }
  const text = `${result.stdout}\n${result.repr ?? ""}`;
  const line = text
    .split("\n")
    .map((l) => l.trim())
    .filter((l) => l.startsWith("{"))
    .at(-1);
  if (!line) return null;
  try {
    const json = JSON.parse(line) as { ok?: boolean } & CamSolid;
    return json.ok ? json : null;
  } catch {
    return recognizeFromStep("freecad", "FreeCAD part", text);
  }
}

function runCmd(cmd: string, args: string[], timeoutMs: number): Promise<string | null> {
  return new Promise((resolve) => {
    const child = spawn(cmd, args, { stdio: ["ignore", "pipe", "pipe"] });
    let out = "";
    const timer = setTimeout(() => {
      child.kill("SIGTERM");
      resolve(null);
    }, timeoutMs);
    child.stdout.on("data", (d: Buffer) => {
      out += d.toString();
    });
    child.stderr.on("data", (d: Buffer) => {
      out += d.toString();
    });
    child.on("error", () => {
      clearTimeout(timer);
      resolve(null);
    });
    child.on("close", () => {
      clearTimeout(timer);
      resolve(out);
    });
  });
}
