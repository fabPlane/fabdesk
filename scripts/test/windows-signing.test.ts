import { describe, expect, test } from "bun:test";
import { createRequire } from "node:module";
import { readFileSync } from "node:fs";
import { join } from "node:path";

const require = createRequire(import.meta.url);
const signing = require("../windows-signing.cjs") as {
  AZURE_REQUIRED: string[];
  windowsSigningFromEnv: (env: Record<string, string | undefined>) => {
    mode: "azure" | "pfx" | "unsigned" | "misconfigured";
    azureSignOptions?: {
      endpoint: string;
      codeSigningAccountName: string;
      certificateProfileName: string;
      publisherName: string;
    };
    error?: string;
    warning?: string;
    requireValidSignature: boolean;
  };
  evaluateAuthenticode: (input: {
    status: string;
    requireValidSignature: boolean;
    mode: string;
  }) => { ok: boolean; unsignedWarning: boolean; message: string };
};
const loadBuilderConfig = require("../../apps/desktop/electron-builder.config.cjs") as () => {
  extends: string;
  win?: { azureSignOptions?: Record<string, string> };
};

const repo = join(import.meta.dir, "../..");
const azureEnv = {
  AZURE_TENANT_ID: "tenant",
  AZURE_CLIENT_ID: "client",
  AZURE_CLIENT_SECRET: "secret",
  AZURE_CODE_SIGNING_ENDPOINT: "https://eus.codesigning.azure.net/",
  AZURE_CODE_SIGNING_ACCOUNT_NAME: "fabdesk",
  AZURE_CODE_SIGNING_CERT_PROFILE_NAME: "fabdesk-cert",
  AZURE_CODE_SIGNING_PUBLISHER_NAME: "TensorFleet",
};

describe("windowsSigningFromEnv", () => {
  test("stays unsigned when no Windows signing env is set", () => {
    const state = signing.windowsSigningFromEnv({});
    expect(state.mode).toBe("unsigned");
    expect(state.azureSignOptions).toBeUndefined();
    expect(state.requireValidSignature).toBe(false);
    expect(state.warning).toContain("unsigned");
    expect(state.warning).toContain("AZURE_TENANT_ID");
    expect(state.warning).toContain("WIN_CSC_LINK");
  });

  test("REQUIRE_WIN_SIGNING fails unsigned Authenticode without enabling Azure", () => {
    const state = signing.windowsSigningFromEnv({ REQUIRE_WIN_SIGNING: "true" });
    expect(state.mode).toBe("unsigned");
    expect(state.azureSignOptions).toBeUndefined();
    expect(state.requireValidSignature).toBe(true);
  });

  test("injects azureSignOptions only when every required Azure var is set", () => {
    const state = signing.windowsSigningFromEnv(azureEnv);
    expect(state.mode).toBe("azure");
    expect(state.requireValidSignature).toBe(true);
    expect(state.azureSignOptions).toEqual({
      endpoint: "https://eus.codesigning.azure.net/",
      codeSigningAccountName: "fabdesk",
      certificateProfileName: "fabdesk-cert",
      publisherName: "TensorFleet",
    });
  });

  test("treats a missing publisher name as a partial Azure configuration", () => {
    const { AZURE_CODE_SIGNING_PUBLISHER_NAME: _, ...withoutPublisher } = azureEnv;
    const state = signing.windowsSigningFromEnv(withoutPublisher);
    expect(state.mode).toBe("misconfigured");
    expect(state.error).toContain("AZURE_CODE_SIGNING_PUBLISHER_NAME");
    expect(state.azureSignOptions).toBeUndefined();
  });

  test("rejects a partial Azure configuration instead of shipping unsigned", () => {
    const state = signing.windowsSigningFromEnv({
      AZURE_TENANT_ID: "tenant",
      AZURE_CLIENT_ID: "client",
    });
    expect(state.mode).toBe("misconfigured");
    expect(state.requireValidSignature).toBe(true);
    expect(state.error).toContain("AZURE_CLIENT_SECRET");
    expect(state.error).toContain("AZURE_CODE_SIGNING_ENDPOINT");
    expect(state.azureSignOptions).toBeUndefined();
  });

  test("falls back to WIN_CSC_LINK when Azure is unset", () => {
    const state = signing.windowsSigningFromEnv({
      WIN_CSC_LINK: "base64-pfx",
      WIN_CSC_KEY_PASSWORD: "pw",
    });
    expect(state.mode).toBe("pfx");
    expect(state.azureSignOptions).toBeUndefined();
    expect(state.requireValidSignature).toBe(true);
  });

  test("Azure takes precedence over WIN_CSC_LINK", () => {
    const state = signing.windowsSigningFromEnv({ ...azureEnv, WIN_CSC_LINK: "base64-pfx" });
    expect(state.mode).toBe("azure");
    expect(state.warning).toContain("WIN_CSC_LINK");
  });
});

describe("evaluateAuthenticode", () => {
  test("Valid always passes", () => {
    expect(signing.evaluateAuthenticode({ status: "Valid", requireValidSignature: true, mode: "azure" })).toMatchObject({
      ok: true,
      unsignedWarning: false,
    });
  });

  test("unsigned is a warning when credentials are not configured", () => {
    const result = signing.evaluateAuthenticode({
      status: "NotSigned",
      requireValidSignature: false,
      mode: "unsigned",
    });
    expect(result.ok).toBe(true);
    expect(result.unsignedWarning).toBe(true);
    expect(result.message).toContain("unsigned");
    expect(result.message).not.toMatch(/signed successfully|was signed/i);
  });

  test("NotSigned fails when credentials or REQUIRE_WIN_SIGNING require a valid signature", () => {
    const result = signing.evaluateAuthenticode({
      status: "NotSigned",
      requireValidSignature: true,
      mode: "azure",
    });
    expect(result.ok).toBe(false);
    expect(result.unsignedWarning).toBe(false);
    expect(result.message).toContain("expected Valid");
  });
});

describe("electron-builder config overlay", () => {
  test("YAML does not enable Azure signing by itself", () => {
    const yml = readFileSync(join(repo, "apps/desktop/electron-builder.yml"), "utf8");
    expect(yml).not.toMatch(/^\s*azureSignOptions:/m);
    expect(yml).toContain("electron-builder.config.cjs");
    expect(yml).toContain("AZURE_CODE_SIGNING_ENDPOINT");
    expect(yml).toContain("WIN_CSC_LINK");
  });

  test("package scripts pass --config electron-builder.config.cjs", () => {
    const pkg = JSON.parse(readFileSync(join(repo, "apps/desktop/package.json"), "utf8")) as {
      scripts: { package: string };
      build?: { extends?: string };
    };
    expect(pkg.scripts.package).toContain("--config electron-builder.config.cjs");
    expect(pkg.build?.extends).toBe("./electron-builder.config.cjs");
  });

  test("config function extends YAML and stays inert without secrets", () => {
    const saved = { ...process.env };
    for (const name of [...signing.AZURE_REQUIRED, "WIN_CSC_LINK", "REQUIRE_WIN_SIGNING"])
      delete process.env[name];
    try {
      expect(loadBuilderConfig()).toEqual({ extends: "./electron-builder.yml" });
    } finally {
      Object.assign(process.env, saved);
    }
  });

  test("config function injects azureSignOptions when Azure env is complete", () => {
    const saved = { ...process.env };
    Object.assign(process.env, azureEnv);
    try {
      const config = loadBuilderConfig();
      expect(config.extends).toBe("./electron-builder.yml");
      expect(config.win?.azureSignOptions).toEqual({
        endpoint: "https://eus.codesigning.azure.net/",
        codeSigningAccountName: "fabdesk",
        certificateProfileName: "fabdesk-cert",
        publisherName: "TensorFleet",
      });
    } finally {
      for (const name of Object.keys(azureEnv)) delete process.env[name];
      Object.assign(process.env, saved);
    }
  });

  test("config function throws on a partial Azure configuration", () => {
    const saved = { ...process.env };
    delete process.env.AZURE_CLIENT_SECRET;
    process.env.AZURE_TENANT_ID = "tenant";
    process.env.AZURE_CLIENT_ID = "client";
    try {
      expect(() => loadBuilderConfig()).toThrow(/partially configured/);
    } finally {
      delete process.env.AZURE_TENANT_ID;
      delete process.env.AZURE_CLIENT_ID;
      Object.assign(process.env, saved);
    }
  });
});

describe("release workflow Windows signing", () => {
  const workflow = readFileSync(join(repo, ".github/workflows/release.yml"), "utf8");
  const ps1 = readFileSync(join(repo, "scripts/verify-windows-signature.ps1"), "utf8");
  const docs = readFileSync(join(repo, "docs/releases.md"), "utf8");

  test("exports Azure and PFX secrets only when set, and packages through the config overlay", () => {
    expect(workflow).toContain("secrets.AZURE_TENANT_ID");
    expect(workflow).toContain("secrets.AZURE_CLIENT_ID");
    expect(workflow).toContain("secrets.AZURE_CLIENT_SECRET");
    expect(workflow).toContain("secrets.AZURE_CODE_SIGNING_ENDPOINT");
    expect(workflow).toContain("secrets.AZURE_CODE_SIGNING_ACCOUNT_NAME");
    expect(workflow).toContain("secrets.AZURE_CODE_SIGNING_CERT_PROFILE_NAME");
    expect(workflow).toContain("secrets.AZURE_CODE_SIGNING_PUBLISHER_NAME");
    expect(workflow).toContain("secrets.WIN_CSC_LINK");
    expect(workflow).toContain("secrets.WIN_CSC_KEY_PASSWORD");
    expect(workflow).toContain("REQUIRE_WIN_SIGNING");
    expect(workflow).toContain("bunx electron-builder --config electron-builder.config.cjs");
    expect(workflow).toContain("Install-Module -Name TrustedSigning");
    expect(workflow).toContain("Invoke-TrustedSigning");
    expect(workflow).toContain("verify-windows-signature.ps1");
    expect(workflow).toMatch(/does not[\s#]+need Azure\.CodeSigning\.Dlib/);
  });

  test("Authenticode script prints Status, subject, thumbprint, and timestamp", () => {
    expect(ps1).toContain("Get-AuthenticodeSignature");
    expect(ps1).toContain("Status:");
    expect(ps1).toContain("Subject:");
    expect(ps1).toContain("Thumbprint:");
    expect(ps1).toContain("Timestamp:");
    expect(ps1).toContain("windows-signing.cjs");
    expect(ps1).toContain("unsigned");
  });

  test("docs list the GitHub Actions secret names", () => {
    for (const name of [
      ...signing.AZURE_REQUIRED,
      "WIN_CSC_LINK",
      "WIN_CSC_KEY_PASSWORD",
      "REQUIRE_WIN_SIGNING",
    ])
      expect(docs).toContain(`\`${name}\``);
  });
});

describe("windows-signing CLI", () => {
  test("--mode unsigned with empty env", () => {
    const result = Bun.spawnSync(["bun", join(repo, "scripts/windows-signing.cjs"), "--mode"], {
      env: { PATH: process.env.PATH, HOME: process.env.HOME },
      stdout: "pipe",
      stderr: "pipe",
    });
    expect(result.exitCode).toBe(0);
    expect(result.stdout.toString().trim()).toBe("unsigned");
  });

  test("--evaluate NotSigned without credentials warns rather than failing", () => {
    const result = Bun.spawnSync(
      ["bun", join(repo, "scripts/windows-signing.cjs"), "--evaluate", "--status", "NotSigned"],
      {
        env: { PATH: process.env.PATH, HOME: process.env.HOME },
        stdout: "pipe",
        stderr: "pipe",
      },
    );
    expect(result.exitCode).toBe(0);
    const body = JSON.parse(result.stdout.toString()) as { ok: boolean; unsignedWarning: boolean; message: string };
    expect(body.ok).toBe(true);
    expect(body.unsignedWarning).toBe(true);
    expect(body.message).toContain("unsigned");
  });

  test("--evaluate NotSigned with Azure env fails", () => {
    const result = Bun.spawnSync(
      ["bun", join(repo, "scripts/windows-signing.cjs"), "--evaluate", "--status", "NotSigned"],
      {
        env: { ...azureEnv, PATH: process.env.PATH, HOME: process.env.HOME },
        stdout: "pipe",
        stderr: "pipe",
      },
    );
    expect(result.exitCode).toBe(1);
    const body = JSON.parse(result.stdout.toString()) as { ok: boolean };
    expect(body.ok).toBe(false);
  });

  test("partial Azure --json exits 1", () => {
    const result = Bun.spawnSync(["bun", join(repo, "scripts/windows-signing.cjs"), "--json"], {
      env: { AZURE_TENANT_ID: "t", PATH: process.env.PATH, HOME: process.env.HOME },
      stdout: "pipe",
      stderr: "pipe",
    });
    expect(result.exitCode).toBe(1);
    expect(JSON.parse(result.stdout.toString()).mode).toBe("misconfigured");
  });
});
