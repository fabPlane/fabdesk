import { expect, test } from "bun:test";
import { execFileSync } from "node:child_process";
import { existsSync, mkdirSync, mkdtempSync, readFileSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { installMcp } from "../../apps/core/src/install-mcp";
import { buildManifest } from "../release-manifest";
import { renderInstaller, writeLocalInstaller } from "../mcp-launcher/render";

test.skipIf(process.platform === "win32")(
  "managed shim quotes paths, forwards arguments and protects other commands",
  async () => {
    const home = mkdtempSync(join(tmpdir(), "fabPlane user's home "));
    try {
      const core = join(home, "core");
      writeFileSync(core, '#!/bin/sh\nprintf "%s\\n" "$@"\n', { mode: 0o755 });
      await installMcp(core + "-portable", home, { portable: true });
      const shim = join(home, ".local/bin/fabplane-mcp");
      expect(readFileSync(shim, "utf8")).toContain("core-portable");
      await installMcp(core, home);
      await installMcp(core + "-portable", home, { portable: true });
      expect(
        execFileSync(shim, ["--project", "a b"], { encoding: "utf8", env: { PATH: "" } }),
      ).toBe("mcp-cli\n--project\na b\n");
      await installMcp(core + "2", home);
      expect(readFileSync(shim, "utf8")).toContain("core2");
      writeFileSync(shim, "user command");
      await expect(installMcp(core, home)).rejects.toThrow("unrelated");
      expect(readFileSync(shim, "utf8")).toBe("user command");
    } finally {
      rmSync(home, { recursive: true, force: true });
    }
  },
);

test.skipIf(process.platform !== "linux" || process.arch !== "x64" || !Bun.which("dpkg-deb"))(
  "Desktop and headless installs use one verified deb",
  () => {
    const home = mkdtempSync(join(tmpdir(), "fabPlane install "));
    try {
      const pkg = join(home, "package");
      const app = join(pkg, "opt/fabPlane");
      for (const dir of [
        "DEBIAN",
        "opt/fabPlane/resources/core",
        "opt/fabPlane/resources/kicad",
        "opt/fabPlane/resources/pcb",
      ])
        mkdirSync(join(pkg, dir), { recursive: true });
      writeFileSync(
        join(pkg, "DEBIAN/control"),
        "Package: fabplane\nVersion: 1\nArchitecture: amd64\nMaintainer: Test <test@example.com>\nDescription: Test\n",
      );
      writeFileSync(join(app, "fabplane"), "#!/bin/sh\n", { mode: 0o755 });
      writeFileSync(
        join(app, "resources/core/fabdesk-core"),
        '#!/bin/sh\necho "$0 $*" >> "$HOME/log"\n',
        { mode: 0o755 },
      );
      const deb = join(home, "fabplane-linux-x64.deb");
      execFileSync("dpkg-deb", ["--build", pkg, deb]);
      writeFileSync(join(home, "fabplane-mac-arm64.zip"), "");
      writeFileSync(join(home, "fabplane-win-x64.exe"), "");
      const { manifest } = buildManifest({
        dir: home,
        version: "1",
        tag: "v1",
        repo: "fabPlane/fabdesk",
        commit: "test",
      });
      const windows = renderInstaller(manifest, true);
      expect(windows).toContain("fabplane-win-x64.exe");
      expect(windows).toContain("@('/S', '/currentuser')");
      expect(windows).not.toContain("7z.exe");
      const script = renderInstaller(manifest);
      writeFileSync(join(home, "curl"), '#!/bin/sh\nfor last do :; done\ncp "$DEB" "$last"\n', {
        mode: 0o755,
      });
      const run = (headless: string, content = script) =>
        execFileSync("sh", ["-c", content], {
          env: {
            HOME: home,
            PATH: home + ":/usr/bin:/bin",
            DEB: deb,
            FABPLANE_NO_DESKTOP_APP: headless,
          },
          stdio: "pipe",
        });
      const target = "bun-linux-x64";
      const sums = join(home, `SHA256SUMS-${target}.txt`);
      const hash = manifest.assets.find((asset) => asset.kind === "deb")!.sha256;
      writeFileSync(sums, `${hash}  fabplane-linux-x64.deb\n`);
      writeLocalInstaller(home, target, "v1");
      const local = join(home, "install.sh");
      const install = () =>
        execFileSync("sh", [local], {
          env: { HOME: home, PATH: home + ":/usr/bin:/bin", FABPLANE_NO_DESKTOP_APP: "1" },
          stdio: "pipe",
        });
      execFileSync("sha256sum", ["-c", sums], { cwd: home });
      install();
      run("1");
      const link = join(home, ".local/bin/fabplane");
      expect(existsSync(link)).toBe(false);
      expect(readFileSync(join(home, "log"), "utf8")).toContain(
        "v1/fabplane/resources/core/fabdesk-core install-mcp",
      );
      // Make another download fail. Enabling the GUI must reuse this exact build.
      writeFileSync(deb, "corrupt");
      run("0");
      expect(existsSync(link)).toBe(true);
      const log = readFileSync(join(home, "log"), "utf8");
      expect(() => run("0", renderInstaller({ ...manifest, tag: "v2" }))).toThrow(
        "checksum mismatch",
      );
      writeLocalInstaller(home, target, "v2");
      expect(() => install()).toThrow("checksum mismatch");
      expect(readFileSync(join(home, "log"), "utf8")).toBe(log);
      run("1");
      expect(readFileSync(join(home, "log"), "utf8")).toEndWith(
        "v1/fabplane/resources/core/fabdesk-core install-mcp\n",
      );
    } finally {
      rmSync(home, { recursive: true, force: true });
    }
  },
);

test("internal artifacts select one local package and reject unsafe or ambiguous names", () => {
  const dir = mkdtempSync(join(tmpdir(), "installer "));
  try {
    for (const [target, name, script] of [
      ["bun-darwin-arm64", "fabplane-mac-arm64.zip", "install.sh"],
      ["bun-windows-x64", "fabplane-win-x64.exe", "install.ps1"],
    ] as const) {
      const sums = join(dir, `SHA256SUMS-${target}.txt`);
      const line = `${"a".repeat(64)}  ${name}\n`;
      writeFileSync(sums, line);
      writeLocalInstaller(dir, target, "v1");
      const content = readFileSync(join(dir, script), "utf8");
      expect(content).toContain(`'${name}'`);
      expect(content).not.toMatch(/@\w+@/);
      if (script === "install.sh" && process.platform === "linux" && process.arch === "x64") {
        expect(() =>
          execFileSync("sh", [join(dir, script)], {
            env: { HOME: dir, PATH: process.env.PATH },
            stdio: "pipe",
          }),
        ).toThrow("different platform");
      }
      writeFileSync(sums, line + line);
      expect(() => writeLocalInstaller(dir, target, "v1")).toThrow("Invalid Desktop asset");
      writeFileSync(sums, line.replace(name, "../" + name));
      expect(() => writeLocalInstaller(dir, target, "v1")).toThrow("checksum entry");
    }
  } finally {
    rmSync(dir, { recursive: true, force: true });
  }
});
