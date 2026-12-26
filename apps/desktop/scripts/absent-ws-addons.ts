import type { Plugin } from "vite";

/**
 * `ws` (bundled into main through `mqtt`) has two optional native speedups that are not installed.
 * It requires each in a try/catch and uses its own JavaScript when that throws. Vite replaces a missing
 * optional peer dependency with a module that throws at startup in dev, before the try/catch, and with
 * an empty object in production, which ws takes for the real thing. This CommonJS module throws where
 * ws requires it instead, so both builds use the JavaScript path.
 */
export function absentWsAddonsPlugin(): Plugin {
  const addons = new Set(["bufferutil", "utf-8-validate"]);
  const prefix = "\0absent-ws-addon:";
  return {
    name: "fabdesk:absent-ws-addons",
    enforce: "pre",
    resolveId(id) {
      return addons.has(id) ? `${prefix}${id}.cjs` : null;
    },
    load(id) {
      if (!id.startsWith(prefix)) return null;
      const name = id.slice(prefix.length, -".cjs".length);
      return `module.exports = {};\nthrow new Error(${JSON.stringify(`${name} is not bundled`)});\n`;
    },
  };
}
