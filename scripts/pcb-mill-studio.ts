/**
 * PCB milling studio: runs `cam_pcb_mill`'s engine on the 2-layer fixture board, renders the desktop
 * `PcbMillView` component with the app's own stylesheet, and writes HTML pages (plus G-code and the
 * setup sheet) for screenshots and manual checks. Not part of the app bundle.
 *
 *   bun run scripts/pcb-mill-studio.ts [outDir]
 *   # then, for PNGs (macOS):
 *   PCB_MILL_STUDIO_SHOTS=1 bun run scripts/pcb-mill-studio.ts docs/screenshots/carvera-air
 */
import { spawnSync } from "node:child_process";
import { mkdir, readFile, writeFile } from "node:fs/promises";
import { mkdtempSync } from "node:fs";
import { tmpdir } from "node:os";
import { dirname, join, resolve } from "node:path";
import { createElement } from "react";
import { renderToStaticMarkup } from "react-dom/server";
import { compile } from "@tailwindcss/node";
import { Scanner } from "@tailwindcss/oxide";
import { CAM_MACHINES, CARVERA_AIR } from "../packages/protocol/src/index";
import { PcbMillSettings, findPcbInputs, writePcbMillJob } from "../packages/tools/src/cam/index";
import { PcbMillView } from "../packages/ui/src/board/PcbMillPanel";
import { DEFAULT_PCB_MILL_FORM, settingsFromForm } from "../packages/ui/src/board/pcb-mill-model";

const ROOT = resolve(import.meta.dir, "..");
const OUT = resolve(process.argv[2] ?? join(tmpdir(), "pcb-mill-studio"));
const FIXTURE = join(ROOT, "packages/tools/test/fixtures/carvera-pcb");
const CHROME = process.env["CHROME_BIN"] ?? "/Applications/Google Chrome.app/Contents/MacOS/Google Chrome";

async function css(): Promise<string> {
  const uiSrc = join(ROOT, "packages/ui/src");
  const input = await readFile(join(uiSrc, "styles.css"), "utf8");
  const compiler = await compile(input, { base: uiSrc, onDependency: () => {} });
  const scanner = new Scanner({ sources: [{ base: uiSrc, pattern: "**/*", negated: false }] });
  return compiler.build(scanner.scan());
}

function page(title: string, body: string, style: string): string {
  return `<!doctype html><html class="dark" lang="en"><head><meta charset="utf-8"/><title>${title}</title>
<style>${style}</style><style>body{margin:0;background:var(--fd-bg);color:var(--fd-fg);font-family:"Inter Variable",ui-sans-serif,system-ui}</style>
</head><body><div style="max-width:1280px">${body}</div></body></html>`;
}

const project = mkdtempSync(join(tmpdir(), "pcb-mill-studio-"));
const { files, names } = await findPcbInputs(FIXTURE);
const settings = PcbMillSettings.parse(settingsFromForm(DEFAULT_PCB_MILL_FORM));
const { job, model, nc, setupMd } = await writePcbMillJob(project, files, names, settings, CARVERA_AIR, "usb-timer");
await mkdir(OUT, { recursive: true });
const style = await css();
const view = (extra: Record<string, unknown>) =>
  renderToStaticMarkup(
    createElement(PcbMillView, {
      machines: CAM_MACHINES,
      machineId: CARVERA_AIR.id,
      onMachine: () => {},
      form: DEFAULT_PCB_MILL_FORM,
      onForm: () => {},
      running: false,
      error: null,
      onGenerate: () => {},
      model,
      ...extra,
    }),
  );
const pages = {
  "01-profile-and-top-preview": view({}),
  "02-bottom-preview-flipped": view({ initialSide: "bottom" }),
  "03-profile-before-generate": view({ model: null }),
};
for (const [name, body] of Object.entries(pages)) await writeFile(join(OUT, `${name}.html`), page(name, body, style));
const gcodeDir = join(OUT, "job");
await mkdir(gcodeDir, { recursive: true });
for (const [n, text] of Object.entries(nc)) await writeFile(join(gcodeDir, n), text);
await writeFile(join(gcodeDir, "setup.md"), setupMd);
console.log(`wrote ${Object.keys(pages).length} pages and ${job.files.length} G-code files to ${OUT}`);

if (process.env["PCB_MILL_STUDIO_SHOTS"] === "1") {
  for (const name of Object.keys(pages)) {
    const html = join(OUT, `${name}.html`);
    const png = join(OUT, `${name}.png`);
    const r = spawnSync(CHROME, ["--headless=new", "--disable-gpu", "--hide-scrollbars", `--screenshot=${png}`, "--window-size=1280,900", `file://${html}`], { stdio: "inherit" });
    if (r.status !== 0) throw new Error(`Chrome screenshot failed for ${name}`);
    console.log(`screenshot ${png}`);
  }
}
void dirname;
