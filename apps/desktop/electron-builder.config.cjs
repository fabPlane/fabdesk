/**
 * electron-builder entry used by `bun run package` and the Release workflow.
 * Loads electron-builder.yml and injects win.azureSignOptions only when Azure
 * Trusted Signing env vars are complete (scripts/windows-signing.cjs).
 * Unsigned local/CI builds keep the YAML config unchanged.
 */
"use strict";

const { windowsSigningFromEnv } = require("../../scripts/windows-signing.cjs");

module.exports = () => {
  const state = windowsSigningFromEnv(process.env);
  if (state.mode === "misconfigured") throw new Error(state.error);
  if (state.azureSignOptions) {
    if (state.warning) console.log(state.warning);
    console.log("electron-builder: Azure Trusted Signing (win.azureSignOptions)");
    return {
      extends: "./electron-builder.yml",
      win: { azureSignOptions: state.azureSignOptions },
    };
  }
  if (state.mode === "pfx") {
    console.log("electron-builder: Windows PFX signing (WIN_CSC_LINK)");
  } else {
    console.log("electron-builder: Windows code signing inactive (unsigned installer)");
  }
  return { extends: "./electron-builder.yml" };
};
