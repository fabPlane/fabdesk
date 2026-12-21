import { AssemblyBoardModelRevision,BOARD_MODEL_REVISION_PATH,BoardSourceSelection,ProjectBoardSources } from "@fabdesk/protocol";
import { CoreHttpError,type CoreClient } from "./CoreClient";
import { dependenciesMatch } from "./dependency-revision";
import { sha256Blob } from "./pcb-preview-revision";
/** Refresh affected legacy previews once even when the PCB itself has not changed. */
export async function needsPreviewExport(receipt: { ledLensVersion?: number | undefined; assemblyPreviewVersion?: number | undefined }, pcb: Blob) {
  if (receipt.ledLensVersion && receipt.assemblyPreviewVersion === 15) return false;
  const text = await pcb.text();
  return ((receipt.assemblyPreviewVersion ?? 0) < 15 && /\(footprint\b/.test(text)) ||
    ((receipt.assemblyPreviewVersion ?? 0) < 12 && /Connector_Wire:SolderWire-|TQFN-16-1EP_3x3mm_P0\.5mm_EP1\.23x1\.23mm/i.test(text)) ||
    ((receipt.assemblyPreviewVersion ?? 0) < 11 && /(?:\(descr\b|\(property\s+"(?:Value|Description)"|SW_Cherry_MX_1\.00u_PCB|USB_C_Receptacle_HRO_TYPE-C-31-M-12)/i.test(text)) ||
    ((receipt.assemblyPreviewVersion ?? 0) < 10 && /\(gr_text\s+"(?:LS|SPK)\d+\s+[\d.]+\s*mm/i.test(text)) ||
    ((receipt.assemblyPreviewVersion ?? 0) < 9 && text.includes('"Connector_Card:microSD_HC_Molex_47219-2001"')) ||
    ((receipt.assemblyPreviewVersion ?? 0) < 8 && /Teensy|MAX98357|speaker|\(gr_circle\b/i.test(text)) ||
    ((receipt.assemblyPreviewVersion??0)<7&&/LED_THT:LED_D3\.0mm|Teensy\s*4\.1|MAX98357A|speaker/i.test(text)) ||
    (!receipt.ledLensVersion && /LED_(?:THT|SMD)\.3dshapes\/LED_/i.test(text)) ||
    ((receipt.assemblyPreviewVersion ?? 0) < 6 && /Raspberry[ _-]*Pi|XIAO|Adafruit|MAX98357|\(property\s+"(?:MPN|Manufacturer Part(?: Number)?|LCSC(?: Part #?)?)"|:(?:ESP32-(?:S3-WROOM-1U?|WROOM-32U?E)|SW_Cherry_MX_1\.00u_PCB|SW_Push_1P1T_XKB_TS-1187A|USB_C_Receptacle_HRO_TYPE-C-31-M-12)"/i.test(text)) ||
    ((receipt.assemblyPreviewVersion ?? 0) < 2 && /teensy|MAX98357|speaker|breakout|devkit|\(gr_text\s+"(?:spk|(?:4|8|16|32)\s*(?:ohms?|Ω))"/i.test(text));
}
/** Read and return the exact model bytes whose status was inspected. No root fallback or second viewer fetch. */
export async function inspectAssemblyBoardModel(client: Pick<CoreClient, "inspectBoardSources" | "readFile" | "readFileBlob">, projectId: string, requested: BoardSourceSelection) {
  const board = Object.freeze(BoardSourceSelection.parse(requested));
  const owned = (raw: ProjectBoardSources) => {
    const data = ProjectBoardSources.parse(raw), row = data.sources.find(row => row.source.id === board.sourceId);
    if (data.projectId !== projectId || data.mode !== "assembly" || data.manifestSha256 !== board.manifestSha256 || row?.status !== "available" || row.source.location !== "project" || !row.pcbSha256) throw new Error("Board source changed or is unavailable. Select it again.");
    return { directory: row.source.directory, sha256: row.pcbSha256 };
  };
  const before = owned(await client.inspectBoardSources(projectId)), prefix = before.directory === "." ? "" : `${before.directory}/`, path = prefix + "renders/board.glb";
  const optional = async <T>(read: () => Promise<T>): Promise<T | null> => { try { return await read(); } catch (error) { if (error instanceof CoreHttpError && error.status === 404) return null; throw error; } };
  const [model, text, pcb] = await Promise.all([optional(() => client.readFileBlob(projectId, path)), optional(() => client.readFile(projectId, prefix + BOARD_MODEL_REVISION_PATH)), client.readFileBlob(projectId, prefix + "board.kicad_pcb")]);
  const [sourceSha256, artifactSha256] = await Promise.all([sha256Blob(pcb), model ? sha256Blob(model) : Promise.resolve(null)]), after = owned(await client.inspectBoardSources(projectId));
  if (before.directory !== after.directory || before.sha256 !== sourceSha256 || after.sha256 !== sourceSha256) throw new Error("PCB changed while checking its model. Recheck this source.");
  let raw: unknown = null; try { raw = JSON.parse(text ?? ""); } catch { /* Unverified legacy model. */ }
  const receipt = AssemblyBoardModelRevision.safeParse(raw);
  const scoped = receipt.success && receipt.data.boardSource.projectId === projectId && receipt.data.boardSource.sourceId === board.sourceId && receipt.data.boardSource.manifestSha256 === board.manifestSha256;
  const state = !model ? "missing-model" : !scoped ? "scope-unverified" : artifactSha256 !== receipt.data.artifactSha256 ? "artifact-changed" : receipt.data.sourceSha256 !== sourceSha256 || await needsPreviewExport(receipt.data, pcb) || !await dependenciesMatch(client, projectId, receipt.data.dependencySnapshot, prefix) ? "source-changed" : "source-unchanged";
  return { projectId, board, sourceSha256, path, model, state, warnings: scoped ? receipt.data.warnings : [], pendingModels: scoped ? receipt.data.pendingModels ?? 0 : 0, artifactSha256 };
}
