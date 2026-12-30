import { useEffect, useMemo, useState } from "react";
import { useCore, useRunTool } from "@fabdesk/client-core";
import { Button, Dialog, Spinner } from "../components/ui";
import { useUiStore } from "../stores/ui";

type CompatFate = "keep" | "convert" | "lost" | "blocked";

type CompatFinding = {
  fate: CompatFate;
  kind: string;
  file: string;
  count: number;
  summary: string;
};

type CompatReport = {
  newerFormat: boolean;
  canExport: boolean;
  findings: CompatFinding[];
  warnings: string[];
};

const FATE_ORDER: CompatFate[] = ["blocked", "lost", "convert", "keep"];
const FATE_LABEL: Record<CompatFate, string> = {
  blocked: "Cannot convert",
  lost: "Lost",
  convert: "Convert",
  keep: "Keep",
};

function asRecord(value: unknown): Record<string, unknown> | null {
  return value && typeof value === "object" ? (value as Record<string, unknown>) : null;
}

function toolJson(result: unknown): Record<string, unknown> | null {
  const rec = asRecord(result);
  if (!rec) return null;
  const nested = asRecord(rec["json"]);
  return nested ?? rec;
}

function asFinding(value: unknown): CompatFinding | null {
  const rec = asRecord(value);
  if (!rec) return null;
  if (rec["fate"] !== "keep" && rec["fate"] !== "convert" && rec["fate"] !== "lost" && rec["fate"] !== "blocked")
    return null;
  if (typeof rec["kind"] !== "string" || typeof rec["summary"] !== "string") return null;
  return {
    fate: rec["fate"],
    kind: rec["kind"],
    file: typeof rec["file"] === "string" ? rec["file"] : "",
    count: typeof rec["count"] === "number" ? rec["count"] : 1,
    summary: rec["summary"],
  };
}

function parseReport(result: unknown): { reportId: string; report: CompatReport } | null {
  const json = toolJson(result);
  if (!json || typeof json["reportId"] !== "string") return null;
  const raw = asRecord(json["report"]) ?? json;
  const findings = Array.isArray(raw["findings"]) ? raw["findings"].flatMap((item) => {
    const finding = asFinding(item);
    return finding ? [finding] : [];
  }) : [];
  return {
    reportId: json["reportId"],
    report: {
      newerFormat: raw["newerFormat"] === true,
      canExport: raw["canExport"] === true,
      findings,
      warnings: Array.isArray(raw["warnings"])
        ? raw["warnings"].filter((item): item is string => typeof item === "string")
        : [],
    },
  };
}

function parseExport(result: unknown): { outDir: string; files: string[] } | null {
  const json = toolJson(result);
  if (!json) return null;
  const outDir = typeof json["outDir"] === "string" ? json["outDir"] : typeof json["path"] === "string" ? json["path"] : null;
  if (!outDir) return null;
  const files = Array.isArray(json["files"])
    ? json["files"].filter((item): item is string => typeof item === "string")
    : [];
  return { outDir, files };
}

export function Kicad10CompatDialog() {
  const open = useUiStore((s) => s.kicad10ExportOpen);
  const projectId = useUiStore((s) => s.activeProjectId);
  const { host } = useCore();
  const reportTool = useRunTool();
  const exportTool = useRunTool();
  const [accepted, setAccepted] = useState<{ outDir: string; files: string[] } | null>(null);

  const close = () => {
    useUiStore.getState().setKicad10ExportOpen(false);
    setAccepted(null);
  };

  const runReport = reportTool.run;
  useEffect(() => {
    if (!open) return;
    setAccepted(null);
    if (!projectId) return;
    void runReport("kicad10_compat_report", { projectId });
  }, [open, projectId, runReport]);

  const parsed = useMemo(() => parseReport(reportTool.state.result), [reportTool.state.result]);
  const grouped = useMemo(() => {
    const groups: Record<CompatFate, CompatFinding[]> = { blocked: [], lost: [], convert: [], keep: [] };
    for (const finding of parsed?.report.findings ?? []) groups[finding.fate].push(finding);
    return groups;
  }, [parsed]);

  const reporting = reportTool.state.status === "running";
  const exporting = exportTool.state.status === "running";
  const reportError = reportTool.state.status === "failed" ? reportTool.state.error : undefined;
  const exportError = exportTool.state.status === "failed" ? exportTool.state.error : undefined;
  const canExport = parsed?.report.canExport === true;
  const newerFormat = parsed?.report.newerFormat === true;

  const accept = async () => {
    if (!projectId || !parsed || !canExport) return;
    const result = await exportTool.run("kicad10_compat_export", {
      projectId,
      report_id: parsed.reportId,
    });
    if (result.status !== "done") return;
    const written = parseExport(result.result);
    if (written) setAccepted(written);
  };

  return (
    <Dialog
      open={open}
      onClose={close}
      closeDisabled={exporting}
      title="Export KiCad 10 copy"
      className="!w-[560px]"
    >
      {!projectId ? (
        <p className="text-sm">Open a project first. Original project files are never modified.</p>
      ) : accepted ? (
        <div className="space-y-4 text-sm">
          <p>Wrote a separate KiCad 10 copy. Original project files were not modified.</p>
          <p className="break-all font-mono text-xs text-muted">{accepted.outDir}</p>
          {accepted.files.length > 0 && (
            <ul className="max-h-40 list-disc space-y-1 overflow-auto pl-5 text-xs text-muted">
              {accepted.files.map((path) => (
                <li key={path}>{path}</li>
              ))}
            </ul>
          )}
          <div className="flex justify-end gap-2">
            {host.openPath ? (
              <Button onClick={() => { const openPath = host.openPath; if (openPath) void openPath(accepted.outDir); }}>Open folder</Button>
            ) : null}
            <Button variant="primary" onClick={close}>
              Done
            </Button>
          </div>
        </div>
      ) : reporting ? (
        <div className="flex items-center gap-2 text-sm text-muted">
          <Spinner />
          Building compatibility report…
        </div>
      ) : reportError ? (
        <div className="space-y-4">
          <p className="text-sm text-danger">{reportError}</p>
          <div className="flex justify-end">
            <Button onClick={close}>Close</Button>
          </div>
        </div>
      ) : parsed ? (
        <div className="space-y-4 text-sm">
          {newerFormat && (
            <div
              role="status"
              className="rounded-lg border border-warning/30 bg-warning/5 p-3 text-warning"
            >
              This project uses a newer KiCad format than KiCad 10. Review what will be kept,
              converted, or lost before writing a separate copy.
            </div>
          )}
          <p className="text-muted">
            {canExport
              ? "A separate KiCad 10 copy can be written after you accept this report. The original project is left untouched."
              : "Export is blocked: a construct cannot be converted safely."}
          </p>
          {FATE_ORDER.map((fate) => {
            const items = grouped[fate];
            if (items.length === 0) return null;
            return (
              <section key={fate}>
                <h3 className="mb-1 text-xs font-semibold uppercase tracking-wide text-muted">
                  {FATE_LABEL[fate]}
                </h3>
                <ul className="space-y-1">
                  {items.map((item) => (
                    <li key={`${item.fate}:${item.kind}:${item.file}`}>
                      <span className="font-medium">{item.kind}</span>
                      {item.file ? <span className="text-muted"> ({item.file})</span> : null}
                      <span className="text-muted"> ×{item.count}</span>
                      <span className="block text-xs text-muted">{item.summary}</span>
                    </li>
                  ))}
                </ul>
              </section>
            );
          })}
          {parsed.report.warnings.length > 0 && (
            <ul className="list-disc space-y-1 pl-5 text-xs text-muted">
              {parsed.report.warnings.map((warning) => (
                <li key={warning}>{warning}</li>
              ))}
            </ul>
          )}
          {exportError && <p className="text-sm text-danger">{exportError}</p>}
          <div className="flex justify-end gap-2">
            <Button onClick={close} disabled={exporting}>
              Cancel
            </Button>
            {canExport && (
              <Button variant="primary" disabled={exporting} onClick={() => void accept()}>
                {exporting ? (
                  <>
                    <Spinner /> Writing copy…
                  </>
                ) : (
                  "Accept and export"
                )}
              </Button>
            )}
          </div>
        </div>
      ) : (
        <div className="flex justify-end">
          <Button onClick={close}>Close</Button>
        </div>
      )}
    </Dialog>
  );
}
