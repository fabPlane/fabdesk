/**
 * Windows installer signing for fabdesk / electron-builder 26.
 *
 * Azure Trusted Signing is used only when every required env var is set; otherwise
 * packaging is unchanged (local and unsigned CI still work). A complete
 * WIN_CSC_LINK (+ WIN_CSC_KEY_PASSWORD) is the PFX/OV fallback.
 *
 * GitHub Actions secrets (export only when non-empty; see docs/releases.md):
 *   AZURE_TENANT_ID
 *   AZURE_CLIENT_ID
 *   AZURE_CLIENT_SECRET
 *   AZURE_CODE_SIGNING_ENDPOINT
 *   AZURE_CODE_SIGNING_ACCOUNT_NAME
 *   AZURE_CODE_SIGNING_CERT_PROFILE_NAME
 *   AZURE_CODE_SIGNING_PUBLISHER_NAME   (optional; certificate CN)
 *   WIN_CSC_LINK, WIN_CSC_KEY_PASSWORD  (PFX/OV fallback)
 *   REQUIRE_WIN_SIGNING                 (optional; fail if the .exe is not Valid)
 */
"use strict";

/** @type {readonly string[]} */
const AZURE_REQUIRED = [
  "AZURE_TENANT_ID",
  "AZURE_CLIENT_ID",
  "AZURE_CLIENT_SECRET",
  "AZURE_CODE_SIGNING_ENDPOINT",
  "AZURE_CODE_SIGNING_ACCOUNT_NAME",
  "AZURE_CODE_SIGNING_CERT_PROFILE_NAME",
];

const AZURE_PUBLISHER = "AZURE_CODE_SIGNING_PUBLISHER_NAME";

/** @param {string | undefined} value */
function nonempty(value) {
  return typeof value === "string" && value.trim() !== "";
}

/** @param {string | undefined} value */
function truthy(value) {
  return /^(1|true|yes|on)$/i.test((value ?? "").trim());
}

/**
 * @param {NodeJS.ProcessEnv | Record<string, string | undefined>} env
 * @returns {{
 *   mode: "azure" | "pfx" | "unsigned" | "misconfigured",
 *   azureSignOptions?: { endpoint: string, codeSigningAccountName: string, certificateProfileName: string, publisherName?: string },
 *   error?: string,
 *   warning?: string,
 *   requireValidSignature: boolean,
 * }}
 */
function windowsSigningFromEnv(env) {
  const present = AZURE_REQUIRED.filter((name) => nonempty(env[name]));
  const missing = AZURE_REQUIRED.filter((name) => !nonempty(env[name]));
  const azureComplete = missing.length === 0;
  const azurePartial = present.length > 0 && missing.length > 0;
  const pfx = nonempty(env.WIN_CSC_LINK);
  const requireSigning = truthy(env.REQUIRE_WIN_SIGNING);

  if (azurePartial) {
    return {
      mode: "misconfigured",
      error:
        `Azure Trusted Signing is partially configured (missing ${missing.join(", ")}). ` +
        `Set all of: ${AZURE_REQUIRED.join(", ")}. ` +
        `Optional: ${AZURE_PUBLISHER}.`,
      requireValidSignature: true,
    };
  }

  if (azureComplete) {
    const publisherName = nonempty(env[AZURE_PUBLISHER]) ? env[AZURE_PUBLISHER].trim() : "";
    return {
      mode: "azure",
      azureSignOptions: {
        endpoint: env.AZURE_CODE_SIGNING_ENDPOINT.trim(),
        codeSigningAccountName: env.AZURE_CODE_SIGNING_ACCOUNT_NAME.trim(),
        certificateProfileName: env.AZURE_CODE_SIGNING_CERT_PROFILE_NAME.trim(),
        ...(publisherName ? { publisherName } : {}),
      },
      ...(pfx
        ? {
            warning:
              "WIN_CSC_LINK is set; Azure Trusted Signing takes precedence via win.azureSignOptions.",
          }
        : {}),
      requireValidSignature: true,
    };
  }

  if (pfx) {
    return { mode: "pfx", requireValidSignature: true };
  }

  return {
    mode: "unsigned",
    warning:
      "Windows installer is unsigned. Add Azure Trusted Signing secrets " +
      `(${AZURE_REQUIRED.join(", ")}, optional ${AZURE_PUBLISHER}) ` +
      "or WIN_CSC_LINK + WIN_CSC_KEY_PASSWORD. Set REQUIRE_WIN_SIGNING=1 to fail unsigned releases.",
    requireValidSignature: requireSigning,
  };
}

/**
 * @param {{ status: string, requireValidSignature: boolean, mode: string }} input
 * @returns {{ ok: boolean, unsignedWarning: boolean, message: string }}
 */
function evaluateAuthenticode(input) {
  const status = String(input.status ?? "").trim() || "Unknown";
  const valid = status.toLowerCase() === "valid";
  if (valid) {
    return { ok: true, unsignedWarning: false, message: `Authenticode Status=${status}` };
  }
  if (input.requireValidSignature) {
    return {
      ok: false,
      unsignedWarning: false,
      message:
        `Authenticode Status=${status} (expected Valid). Windows signing is required ` +
        `(mode=${input.mode}, credentials configured or REQUIRE_WIN_SIGNING is set).`,
    };
  }
  return {
    ok: true,
    unsignedWarning: true,
    message:
      `Authenticode Status=${status}. The artifact is unsigned; it was not signed in this build. ` +
      "Add Azure Trusted Signing or WIN_CSC_LINK secrets to sign Windows installers.",
  };
}

function printCli() {
  const args = process.argv.slice(2);
  const env = process.env;
  const state = windowsSigningFromEnv(env);
  if (args.includes("--mode")) {
    process.stdout.write(`${state.mode}\n`);
    if (state.mode === "misconfigured") {
      process.stderr.write(`${state.error}\n`);
      process.exit(1);
    }
    return;
  }
  if (args.includes("--evaluate")) {
    const statusIdx = args.indexOf("--status");
    const status = statusIdx >= 0 ? args[statusIdx + 1] : "";
    const result = evaluateAuthenticode({
      status: status ?? "",
      requireValidSignature: state.requireValidSignature,
      mode: state.mode,
    });
    process.stdout.write(`${JSON.stringify(result)}\n`);
    process.exit(result.ok ? 0 : 1);
  }
  process.stdout.write(`${JSON.stringify(state)}\n`);
  if (state.mode === "misconfigured") process.exit(1);
}

module.exports = {
  AZURE_REQUIRED,
  AZURE_PUBLISHER,
  windowsSigningFromEnv,
  evaluateAuthenticode,
};

if (require.main === module) printCli();
