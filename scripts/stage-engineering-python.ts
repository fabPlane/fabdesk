/** Run on the native release runner, before electron-builder signs the app. */
import { cp, mkdtemp, readdir, rm, writeFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join, resolve } from "node:path";
import { bootstrapUv } from "@fabdesk/tools";
import { engineeringRequirements, bundledInterpreter } from "../apps/core/src/engineering-python";

const pythonVersion = "3.12.16";

export async function stageEngineeringPython(resources: string, target: string) {
  const platform = process.platform === "win32" ? "windows" : process.platform;
  if (target !== platform + "-" + process.arch)
    throw Error("Engineering Python needs a native build runner for " + target);

  const work = await mkdtemp(join(tmpdir(), "fp-python-"));
  const dest = join(resources, "engineering-python");
  const env = { ...process.env, UV_NO_CONFIG: "1", PYTHONDONTWRITEBYTECODE: "1" };
  const run = async (cmd: string[]) => {
    const code = await Bun.spawn(cmd, { cwd: work, env, stdout: "inherit", stderr: "inherit" })
      .exited;
    if (code !== 0) throw Error(cmd[0] + " failed with exit code " + code);
  };
  try {
    // Pin uv as well as CPython. uv verifies its standalone distributions against embedded hashes.
    const uv = await bootstrapUv(join(work, "tools"));
    const root = join(work, "runtime");
    await run([
      uv,
      "python",
      "install",
      "--no-bin",
      "--no-registry",
      "--install-dir",
      root,
      pythonVersion,
    ]);
    const runtime = (await readdir(root, { withFileTypes: true })).find(
      (e) => e.isDirectory() && e.name.startsWith("cpython-" + pythonVersion + "-"),
    );
    if (!runtime) throw Error("Missing standalone CPython " + pythonVersion);
    const src = join(root, runtime.name);
    const wheels = join(work, "wheels.txt");
    await writeFile(wheels, engineeringRequirements);
    const site = join(
      src,
      process.platform === "win32" ? "Lib" : "lib/python3.12",
      "site-packages",
    );
    await run([
      uv,
      "pip",
      "install",
      "--python",
      join(src, bundledInterpreter),
      "--target",
      site,
      "--link-mode",
      "copy",
      "--require-hashes",
      "--only-binary",
      ":all:",
      "-r",
      wheels,
    ]);
    // Do not ship console scripts with shebangs pointing into the temporary build directory.
    await rm(join(site, "bin"), { recursive: true, force: true });
    await rm(join(site, "Scripts"), { recursive: true, force: true });
    await cp(src, dest, {
      recursive: true,
      verbatimSymlinks: true,
      errorOnExist: true,
      force: false,
      filter: (path) => !/([\\/]__pycache__|\.pyc|\.map)$/i.test(path),
    });
    // Exercise the copy at its final location without user packages or a build-time PYTHONPATH.
    await run([
      join(dest, bundledInterpreter),
      "-I",
      "-B",
      "-c",
      `
from pathlib import Path
import sys, ssl, numpy, scipy.optimize, shapely, sexpdata, kipy
from kipy import KiCad
root = Path(sys.argv[1]).resolve()
assert Path(sys.prefix).resolve() == root
for module in (numpy, scipy, shapely, sexpdata, kipy):
    assert Path(module.__file__).resolve().is_relative_to(root), module
assert abs(scipy.optimize.minimize_scalar(lambda x: (x-3)**2).x - 3) < 1e-6
assert shapely.Point(0,0).distance(shapely.Point(3,4)) == 5
print("Verified bundled Python", sys.version, root)
`,
      dest,
    ]);
  } finally {
    await rm(work, { recursive: true, force: true });
  }
}

if (import.meta.main) {
  const [, , resources, target] = process.argv;
  if (!resources || !target) throw Error("Expected resources directory and target");
  await stageEngineeringPython(resolve(resources), target);
}
