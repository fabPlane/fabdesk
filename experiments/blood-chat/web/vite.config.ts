import tailwindcss from "@tailwindcss/vite";
import react from "@vitejs/plugin-react";
import { resolve } from "node:path";
import { defineConfig } from "vite";

const ui = resolve(__dirname, "../../../packages/ui/src");

export default defineConfig({
  root: __dirname,
  // Built outside the repository: this is a throwaway page for the prototype.
  build: { outDir: process.env["FAB_EMBED_OUT"] ?? "/tmp/fab-embed", emptyOutDir: true, chunkSizeWarningLimit: 3000 },
  resolve: {
    alias: [
      { find: /^@fabdesk\/ui$/, replacement: resolve(ui, "index.ts") },
      { find: "@fabdesk/ui/styles.css", replacement: resolve(ui, "styles.css") },
      { find: /^@fabdesk\/client-core$/, replacement: resolve(__dirname, "../../../packages/client-core/src/index.ts") },
    ],
    dedupe: ["react", "react-dom", "@tanstack/react-query", "zustand"],
  },
  plugins: [react(), tailwindcss()],
  define: { "process.env.IS_PREACT": JSON.stringify("false"), __FABDESK_RELEASE_NOTES__: "null" },
});
