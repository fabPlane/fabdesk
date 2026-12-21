import { describe, expect, test } from "bun:test";
import { mkdtempSync, readFileSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join, win32 } from "node:path";
import {
  DEFAULT_DEV_CORE_PORT,
  DEV_APP_USER_MODEL_ID,
  DEV_CORE_HOME_DIR,
  DEV_DESKTOP_NAME,
  DEV_LINUX_WM_CLASS,
  DEV_PRODUCT_NAME,
  LINUX_DEV_DESKTOP_ENTRY_MARKER,
  PROD_APP_USER_MODEL_ID,
  PROD_CORE_HOME_DIR,
  PROD_PRODUCT_NAME,
  applyDesktopIdentity,
  desktopIdentity,
  explicitUserDataDir,
  linuxDesktopEntryDir,
  linuxDevDesktopEntry,
  parseDevProfileFlag,
  platformAppDataDir,
  resolveCoreHome,
  resolveDevCorePort,
  resolveUserDataPath,
  spawnCorePort,
  syncLinuxDevDesktopEntry,
  useDevProfile,
  useLocalAuth,
  type IdentityApp,
  developmentIconFile,
} from "./dev-profile";

describe("desktop account sign-in", () => {
  for (const devProfile of [true, false]) {
    test(`profile dev=${devProfile} requires an opt-in to skip sign-in`, () => {
      expect(useLocalAuth({ devProfile, preference: undefined, env: {} })).toBe(false);
      expect(useLocalAuth({ devProfile, preference: true, env: {} })).toBe(true);
      const env = { FABDESK_AUTH_MODE: "local" };
      expect(useLocalAuth({ devProfile, preference: undefined, env })).toBe(devProfile);
      expect(useLocalAuth({ devProfile, preference: false, env })).toBe(false);
    });
  }
});

function fakeApp(appData = "/home/me/.config"): IdentityApp & {
  calls: {
    setName?: string;
    userData?: string;
    aumid?: string;
    desktopName?: string;
    switches: Array<[string, string | undefined]>;
  };
} {
  const calls: {
    setName?: string;
    userData?: string;
    aumid?: string;
    desktopName?: string;
    switches: Array<[string, string | undefined]>;
  } = { switches: [] };
  const paths = { appData, userData: join(appData, "fabPlane") };
  return {
    calls,
    setName(name) {
      calls.setName = name;
    },
    getPath(name) {
      return paths[name];
    },
    setPath(name, path) {
      if (name === "userData") {
        calls.userData = path;
        paths.userData = path;
      }
    },
    setAppUserModelId(id) {
      calls.aumid = id;
    },
    setDesktopName(name) {
      calls.desktopName = name;
    },
    commandLine: {
      appendSwitch(key, value) {
        calls.switches.push([key, value]);
      },
    },
  };
}

describe("useDevProfile", () => {
  test("unpackaged is the default dev copy; packaged is production", () => {
    expect(useDevProfile({ packaged: false, env: {} })).toBe(true);
    expect(useDevProfile({ packaged: true, env: {} })).toBe(false);
  });

  test("FABDESK_DEV_PROFILE overrides packaged and unpackaged", () => {
    expect(useDevProfile({ packaged: true, env: { FABDESK_DEV_PROFILE: "1" } })).toBe(true);
    expect(useDevProfile({ packaged: true, env: { FABDESK_DEV_PROFILE: "true" } })).toBe(true);
    expect(useDevProfile({ packaged: false, env: { FABDESK_DEV_PROFILE: "0" } })).toBe(false);
    expect(useDevProfile({ packaged: false, env: { FABDESK_DEV_PROFILE: "false" } })).toBe(false);
  });

  test("unknown flag values fall back to packaged", () => {
    expect(parseDevProfileFlag(undefined)).toBeUndefined();
    expect(parseDevProfileFlag("")).toBeUndefined();
    expect(parseDevProfileFlag("yes")).toBeUndefined();
    expect(useDevProfile({ packaged: true, env: { FABDESK_DEV_PROFILE: "yes" } })).toBe(false);
  });
});

describe("developmentIconFile", () => {
  test("unpackaged runs show the DEV band icon", () => {
    expect(developmentIconFile({ packaged: false, platform: "darwin", env: {} })).toBe("dev/icon.png");
    expect(developmentIconFile({ packaged: false, platform: "win32", env: {} })).toBe("dev/icon.ico");
    expect(developmentIconFile({ packaged: false, platform: "linux", env: {} })).toBe("dev/icon-512.png");
  });

  test("FABDESK_DEV_ICON=0 shows the plain icon", () => {
    const env = { FABDESK_DEV_ICON: "0" };
    expect(developmentIconFile({ packaged: false, platform: "darwin", env })).toBe("icon.png");
    expect(developmentIconFile({ packaged: false, platform: "win32", env })).toBe("icon.ico");
    expect(developmentIconFile({ packaged: false, platform: "linux", env })).toBe("icons/512x512.png");
  });

  test("packaged apps keep the icon in their bundle", () => {
    expect(developmentIconFile({ packaged: true, platform: "darwin", env: {} })).toBeUndefined();
  });
});

describe("desktopIdentity", () => {
  test("dev and prod names, AUMIDs and core homes differ", () => {
    const dev = desktopIdentity(true);
    const prod = desktopIdentity(false);
    expect(dev.productName).toBe(DEV_PRODUCT_NAME);
    expect(prod.productName).toBe(PROD_PRODUCT_NAME);
    expect(dev.appUserModelId).toBe(DEV_APP_USER_MODEL_ID);
    expect(prod.appUserModelId).toBe(PROD_APP_USER_MODEL_ID);
    expect(dev.appUserModelId).not.toBe(prod.appUserModelId);
    expect(dev.coreHomeDirName).toBe(DEV_CORE_HOME_DIR);
    expect(prod.coreHomeDirName).toBe(PROD_CORE_HOME_DIR);
    expect(dev.desktopName).toBe(DEV_DESKTOP_NAME);
    expect(dev.linuxWmClass).toBe(DEV_LINUX_WM_CLASS);
    expect(dev.defaultCorePort).toBe(DEFAULT_DEV_CORE_PORT);
  });
});

describe("paths", () => {
  test("userData and core home are distinct for each profile on every platform", () => {
    const linux = { HOME: "/home/me" };
    expect(resolveUserDataPath({ productName: PROD_PRODUCT_NAME, env: linux, platform: "linux" })).toBe(
      "/home/me/.config/fabPlane",
    );
    expect(resolveUserDataPath({ productName: DEV_PRODUCT_NAME, env: linux, platform: "linux" })).toBe(
      "/home/me/.config/fabPlane Dev",
    );
    expect(resolveCoreHome({ env: linux, platform: "linux", dirName: PROD_CORE_HOME_DIR })).toBe(
      "/home/me/.config/fabdesk",
    );
    expect(resolveCoreHome({ env: linux, platform: "linux", dirName: DEV_CORE_HOME_DIR })).toBe(
      "/home/me/.config/fabdesk-dev",
    );

    const mac = { HOME: "/Users/me" };
    expect(resolveUserDataPath({ productName: DEV_PRODUCT_NAME, env: mac, platform: "darwin" })).toBe(
      "/Users/me/Library/Application Support/fabPlane Dev",
    );
    expect(resolveCoreHome({ env: mac, platform: "darwin", dirName: DEV_CORE_HOME_DIR })).toBe(
      "/Users/me/Library/Application Support/fabdesk-dev",
    );

    const win = { HOME: "C:/Users/me", APPDATA: "C:/Users/me/AppData/Roaming" };
    expect(resolveUserDataPath({ productName: DEV_PRODUCT_NAME, env: win, platform: "win32" })).toBe(
      win32.join("C:/Users/me/AppData/Roaming", "fabPlane Dev"),
    );
    expect(resolveCoreHome({ env: win, platform: "win32", dirName: DEV_CORE_HOME_DIR })).toBe(
      win32.join("C:/Users/me/AppData/Roaming", "fabdesk-dev"),
    );
  });

  test("honors XDG_CONFIG_HOME, APPDATA and FABDESK_HOME", () => {
    expect(platformAppDataDir({ HOME: "/home/me", XDG_CONFIG_HOME: "/home/me/.cfg" }, "linux")).toBe("/home/me/.cfg");
    expect(resolveUserDataPath({ productName: DEV_PRODUCT_NAME, env: { HOME: "/home/me", XDG_CONFIG_HOME: "/x" }, platform: "linux" })).toBe(
      "/x/fabPlane Dev",
    );
    expect(resolveCoreHome({ env: { FABDESK_HOME: "/tmp/custom", HOME: "/home/me" }, platform: "linux", dirName: DEV_CORE_HOME_DIR })).toBe(
      "/tmp/custom",
    );
    expect(resolveCoreHome({ env: { FABDESK_HOME: "  ", HOME: "/home/me" }, platform: "linux", dirName: DEV_CORE_HOME_DIR })).toBe(
      "/home/me/.config/fabdesk-dev",
    );
  });
});

describe("ports", () => {
  test("dev-profile uses the fixed port; packaged production and binary overrides use random", () => {
    expect(resolveDevCorePort({})).toBe(DEFAULT_DEV_CORE_PORT);
    expect(resolveDevCorePort({ FABDESK_DEV_PORT: "47999" })).toBe("47999");
    expect(spawnCorePort({ packaged: false, devProfile: true })).toBe(DEFAULT_DEV_CORE_PORT);
    expect(spawnCorePort({ packaged: true, devProfile: true, env: { FABDESK_DEV_PORT: "47832" } })).toBe("47832");
    expect(spawnCorePort({ packaged: true, devProfile: false })).toBe("0");
    expect(spawnCorePort({ packaged: false, devProfile: false })).toBe("0");
    expect(spawnCorePort({ packaged: false, devProfile: true, binaryOverride: true })).toBe("0");
  });
});

describe("applyDesktopIdentity", () => {
  test("unpackaged sets name, userData, AUMID, Linux class and FABDESK_HOME", () => {
    const { calls, ...app } = fakeApp();
    const env: NodeJS.ProcessEnv = { HOME: "/home/me" };
    const identity = applyDesktopIdentity(app, { packaged: false, env, platform: "linux" });
    expect(identity.devProfile).toBe(true);
    expect(calls.setName).toBe(DEV_PRODUCT_NAME);
    expect(calls.userData).toBe("/home/me/.config/fabPlane Dev");
    expect(calls.aumid).toBe(DEV_APP_USER_MODEL_ID);
    expect(calls.desktopName).toBe(DEV_DESKTOP_NAME);
    expect(calls.switches).toEqual([["class", DEV_LINUX_WM_CLASS]]);
    expect(env["FABDESK_HOME"]).toBe("/home/me/.config/fabdesk-dev");
  });

  test("packaged production is a no-op so existing ~/.config/fabPlane keeps working", () => {
    const { calls, ...app } = fakeApp();
    const env: NodeJS.ProcessEnv = { HOME: "/home/me" };
    const identity = applyDesktopIdentity(app, { packaged: true, env, platform: "linux" });
    expect(identity).toEqual(desktopIdentity(false));
    expect(calls.setName).toBeUndefined();
    expect(calls.userData).toBeUndefined();
    expect(calls.aumid).toBeUndefined();
    expect(calls.desktopName).toBeUndefined();
    expect(calls.switches).toEqual([]);
    expect(env["FABDESK_HOME"]).toBeUndefined();
  });

  test("FABDESK_DEV_PROFILE=1 applies the isolated identity to a packaged build", () => {
    const { calls, ...app } = fakeApp("/Users/me/Library/Application Support");
    const env: NodeJS.ProcessEnv = { HOME: "/Users/me", FABDESK_DEV_PROFILE: "1" };
    applyDesktopIdentity(app, { packaged: true, env, platform: "darwin" });
    expect(calls.setName).toBe(DEV_PRODUCT_NAME);
    expect(calls.userData).toBe("/Users/me/Library/Application Support/fabPlane Dev");
    expect(env["FABDESK_HOME"]).toBe("/Users/me/Library/Application Support/fabdesk-dev");
    expect(calls.desktopName).toBeUndefined();
    expect(calls.switches).toEqual([]);
  });

  test("leaves an explicit FABDESK_HOME alone", () => {
    const { ...app } = fakeApp();
    const env: NodeJS.ProcessEnv = { HOME: "/home/me", FABDESK_HOME: "/tmp/mine" };
    applyDesktopIdentity(app, { packaged: false, env, platform: "linux" });
    expect(env["FABDESK_HOME"]).toBe("/tmp/mine");
  });

  test("explicitUserDataDir reads --user-data-dir from argv", () => {
    expect(explicitUserDataDir(["electron", "--user-data-dir=/tmp/fabdesk-sentry-test"])).toBe("/tmp/fabdesk-sentry-test");
    expect(explicitUserDataDir(["electron", "--user-data-dir", "/tmp/other"])).toBe("/tmp/other");
    expect(explicitUserDataDir(["electron", "--no-sandbox"])).toBeUndefined();
  });

  test("keeps an explicit --user-data-dir instead of resetting to fabPlane Dev", () => {
    const { calls, ...app } = fakeApp();
    const env: NodeJS.ProcessEnv = { HOME: "/home/me" };
    applyDesktopIdentity(app, {
      packaged: false,
      env,
      platform: "linux",
      argv: ["electron", "--user-data-dir=/tmp/fabdesk-sentry-test"],
    });
    expect(calls.setName).toBe(DEV_PRODUCT_NAME);
    expect(calls.userData).toBeUndefined();
  });
});

describe("syncLinuxDevDesktopEntry", () => {
  test("linuxDesktopEntryDir honors XDG_DATA_HOME and falls back to ~/.local/share", () => {
    expect(linuxDesktopEntryDir({ HOME: "/home/me", XDG_DATA_HOME: "/home/me/.data" })).toBe(
      "/home/me/.data/applications",
    );
    expect(linuxDesktopEntryDir({ HOME: "/home/me" })).toBe("/home/me/.local/share/applications");
  });

  test("linuxDevDesktopEntry writes a valid desktop file", () => {
    const content = linuxDevDesktopEntry({
      name: DEV_PRODUCT_NAME,
      wmClass: DEV_LINUX_WM_CLASS,
      iconPath: "/opt/repo/apps/desktop/build/dev/icon-512.png",
    });
    expect(content).toContain(LINUX_DEV_DESKTOP_ENTRY_MARKER);
    expect(content).toContain("StartupWMClass=fabplane-dev");
    expect(content).toContain("NoDisplay=true");
    if (process.platform === "linux" && Bun.which("desktop-file-validate")) {
      const dir = mkdtempSync(join(tmpdir(), "fabdesk-desktop-validate-"));
      try {
        const file = join(dir, DEV_DESKTOP_NAME);
        writeFileSync(file, content, "utf8");
        const check = Bun.spawnSync(["desktop-file-validate", file], { stdout: "pipe", stderr: "pipe" });
        expect(check.exitCode).toBe(0);
      } finally {
        rmSync(dir, { recursive: true, force: true });
      }
    }
  });

  test("writes, updates on opt-out, skips packaged/non-linux, and preserves unmanaged files", () => {
    const root = mkdtempSync(join(tmpdir(), "fabdesk-desktop-entry-"));
    try {
      const env = { HOME: root, XDG_DATA_HOME: join(root, "xdg-data") };
      const dev = desktopIdentity(true);
      const prod = desktopIdentity(false);

      expect(
        syncLinuxDevDesktopEntry({ packaged: true, platform: "linux", identity: dev, iconPath: "/x.png", env }),
      ).toBeUndefined();
      expect(
        syncLinuxDevDesktopEntry({ packaged: false, platform: "darwin", identity: dev, iconPath: "/x.png", env }),
      ).toBeUndefined();
      expect(
        syncLinuxDevDesktopEntry({ packaged: false, platform: "linux", identity: prod, iconPath: "/x.png", env }),
      ).toBeUndefined();

      const target = syncLinuxDevDesktopEntry({
        packaged: false,
        platform: "linux",
        identity: dev,
        iconPath: "/repo/apps/desktop/build/dev/icon-512.png",
        env,
      });
      expect(target).toBe(join(root, "xdg-data", "applications", DEV_DESKTOP_NAME));
      expect(readFileSync(target!, "utf8")).toContain("Icon=/repo/apps/desktop/build/dev/icon-512.png");

      const updated = syncLinuxDevDesktopEntry({
        packaged: false,
        platform: "linux",
        identity: dev,
        iconPath: "/repo/apps/desktop/build/icons/512x512.png",
        env,
      });
      expect(updated).toBe(target);
      expect(readFileSync(target!, "utf8")).toContain("Icon=/repo/apps/desktop/build/icons/512x512.png");

      writeFileSync(target!, "[Desktop Entry]\nName=Custom\n", "utf8");
      expect(
        syncLinuxDevDesktopEntry({
          packaged: false,
          platform: "linux",
          identity: dev,
          iconPath: "/repo/apps/desktop/build/dev/icon-512.png",
          env,
        }),
      ).toBeUndefined();
      expect(readFileSync(target!, "utf8")).toBe("[Desktop Entry]\nName=Custom\n");
    } finally {
      rmSync(root, { recursive: true, force: true });
    }
  });
});
