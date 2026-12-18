import { expect, test } from "bun:test";
import { mkdtemp, rm, readdir, writeFile, chmod } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { cliUsage } from "./main";
import lock from "./engineering-lock.json";

test("engineering Python stays optional and its extra dependencies are pinned", () => {
  for (const mode of ["substrate", "programmable"]) {
    const help = cliUsage({ FABDESK_AGENT_INTERFACE: mode });
    expect(help).not.toContain("fabpcb python");
    expect(help).not.toContain("fabpcb inspect");
  }
  const packages = lock.join("\n").replaceAll("\\\n", "").trim().split("\n");
  expect(packages.some((pkg) => pkg.startsWith("kicad-python=="))).toBe(true);
  expect(packages.some((pkg) => pkg.startsWith("sexpdata=="))).toBe(true);
  for (const pkg of packages) {
    expect(pkg).toMatch(/^[a-z0-9-]+==[0-9.]+.*--hash=sha256:[0-9a-f]{64}$/);
  }
});

test.skipIf(process.platform === "win32")(
  "engineering Python runs offline with private IPC and cleans up after failure",
  async () => {
    const dir = await mkdtemp(join(tmpdir(), "fp-test-"));
    try {
      const cli = join(dir, "kicad-cli");
      const python = join(dir, "python");
      const board = join(dir, "project copy.kicad_pcb");
      await writeFile(board, "(kicad_pcb)");
      await writeFile(
        cli,
        `#!/bin/sh
if [ "$1" = version ] || [ "$1" = --version ]; then echo 10.99.0; exit; fi
[ "$1" = api-server ] && [ "$3" = --socket ] && [ "$5" = --token ] && [ -f "$7" ] || exit 10
echo "$6" > "$4"
echo "KiCad API server listening at ipc://$4"
exec sleep 60
`,
      );
      await writeFile(
        python,
        `#!/bin/sh
[ -z "$PYTHONPATH$PYTHONHOME$VIRTUAL_ENV" ] || exit 11
[ "$1" = "-c" ] && [ "$2" = "a b" ] || exit 12
[ "$KICAD_API_TOKEN" = "$(cat "\${KICAD_API_SOCKET#ipc://}")" ] || exit 13
echo "script output"
exit 17
`,
      );
      await Promise.all([chmod(cli, 0o700), chmod(python, 0o700)]);
      const proc = Bun.spawn(
        [
          process.execPath,
          join(import.meta.dir, "main.ts"),
          "python",
          "--board",
          board,
          "-c",
          "a b",
        ],
        {
          env: {
            PATH: process.env.PATH,
            FABDESK_HOME: dir,
            FABDESK_PYTHON: python,
            KICAD_CLI: cli,
            TMPDIR: dir,
            PYTHONPATH: "wrong",
            PYTHONHOME: "wrong",
            VIRTUAL_ENV: "wrong",
          },
          stdout: "pipe",
          stderr: "inherit",
        },
      );
      expect(await new Response(proc.stdout).text()).toBe("script output\n");
      expect(await proc.exited).toBe(17);
      expect((await readdir(dir)).filter((path) => path.startsWith("fp-"))).toEqual([]);
    } finally {
      await rm(dir, { recursive: true, force: true });
    }
  },
);
