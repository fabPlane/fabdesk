import { PartSources } from "./PartSources";
import { summarizeModelWarnings } from "./model-warnings";
import { ModelTransfers } from "./ModelTransfers";
import { expect, test } from "bun:test";
import { renderToStaticMarkup } from "react-dom/server";
import { missingModelReferences, ModelExportNotes } from "./ModelExportNotes";

test("export notes count missing references rather than duplicate path warnings", () => {
  const warnings = ["Could not add 3D model for SW1.", "File not found: ${KICAD10_3DMODEL_DIR}/switch.step", "Could not add 3D model for J1.", "Could not add 3D model for SW1."];
  expect(missingModelReferences(warnings)).toEqual(["SW1", "J1"]);
  const html = renderToStaticMarkup(<ModelExportNotes projectId="p" warnings={warnings} />);
  expect(html).toContain("2 component models missing");
  expect(html).toContain("SW1, J1");
  expect(html).toContain("Review missing models");
  expect(html).toContain("Components missing 3D models");
  expect(html.match(/3D model not included/g)).toHaveLength(2);
  expect(html).not.toContain("4 notes");
  expect(html).toContain("Technical details");
  expect(html).toContain("Find missing models");
  expect(html).toContain("incomplete preview");
  expect(html).toContain("switch.step");
  expect(html).toContain("<details");
  expect(html).not.toContain("<details open");
});

test("unknown warnings remain actionable without inventing missing components", () => {
  const html = renderToStaticMarkup(<ModelExportNotes projectId="p" warnings={["Exporter requires review."]} />);
  expect(html).toContain("Model export needs review");
  expect(html).toContain("Exporter requires review.");
  expect(html).not.toContain("component models missing");
});

test("assembly gaps are visible even with fully loaded socket models", () => {
  const warnings = ["Assembly model missing for Teensy 4.1 (J1/J2). Showing approximate geometry."];
  const html = renderToStaticMarkup(<ModelExportNotes projectId="p" warnings={warnings} />);
  expect(html).toContain('aria-label="Missing assembly models"');
  expect(html).toContain("Teensy 4.1 (J1/J2)");
  expect(missingModelReferences(warnings)).toEqual([]);
});

test("an estimated switch is not also reported as an empty placement", () => {
  const warnings = ["Could not add 3D model for SW1.", "Assembly model missing for SW1. Approximate preview only.", "Could not add 3D model for J2."];
  const html = renderToStaticMarkup(<ModelExportNotes projectId="p" warnings={warnings} />);
  expect(html).toContain("Approximate geometry for SW1.");
  expect(html).toContain("1 component model missing");
  expect(html).toContain("could not include models for J2.");
});

test("shows the source of preview-only CAD without reporting an incomplete export", () => {
 const warnings = [
   "Preview bodies | 4 | 4 | 1",
   "Preview STEP | Manufacturer | Espressif | https://example.invalid/m.step | U1",
   "Preview STEP | Family | KiSwitch MX plate | https://example.invalid/f.step | SW1, SW2",
 ];
 const html=renderToStaticMarkup(<ModelExportNotes projectId="p" warnings={warnings}/>);
 expect(html).toContain("Espressif");
 expect(html).toContain("Board library");
 expect(html).toContain("Family example");
 expect(html).toContain("SW1, SW2");
 expect(html).not.toContain("incomplete preview");
 expect(html).not.toContain("Find missing models");
});

test("model activity provides stage, matching references, source and escaped model names", () => {
  const html = renderToStaticMarkup(<ModelTransfers rows={["Downloading · U1, U2 · XIAO RP2040 · Seeed Studio", "Searching · R1 · <custom> · EasyEDA"]} />);
  for (const text of ["Downloading", "Searching", "U1, U2", "XIAO RP2040", "Seeed Studio", "&lt;custom&gt;", 'aria-live="polite"']) expect(html).toContain(text);
});

test("representative bodies remain visibly illustrative",()=>{
 const summary=summarizeModelWarnings(["Preview STEP | Illustration | KiCad example | https://example.invalid/body.step | C3","Preview bodies | 1 | 1 | 0","C3: no 3D model is assigned"]);
 expect(summary.status).toBe("1/1 body · 1 illustration");
 expect(summary.absent).toEqual([]);
});
