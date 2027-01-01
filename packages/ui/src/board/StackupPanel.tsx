import {
  BoardStackup,
  BOARD_STACKUP_PATH,
  defaultStackup,
  groupCopperLayers,
  kicadCompatibility,
  NATIVE_COPPER_LAYER_LIMIT,
  stackupCrossSectionSvg,
  stackupIsometricSvg,
  visibleCopper,
  type CopperRole,
  type LayerViewFilter,
} from "@fabdesk/protocol";
import { useCoreClient, useProject } from "@fabdesk/client-core";
import { useCallback, useEffect, useMemo, useState } from "react";
import { Button, Spinner } from "../components/ui";

const GROUPS: { id: CopperRole | "all"; label: string }[] = [
  { id: "all", label: "All" },
  { id: "signal", label: "Signal" },
  { id: "power", label: "Power" },
  { id: "ground", label: "Ground" },
];

function emptyFilter(): LayerViewFilter {
  return { hidden: new Set(), isolated: null, group: "all" };
}

export function StackupPanel({ projectId }: { projectId: string }) {
  const client = useCoreClient();
  const project = useProject(projectId);
  const [stackup, setStackup] = useState<BoardStackup | null>(null);
  const [missing, setMissing] = useState(false);
  const [error, setError] = useState<string | null>(null);
  const [busy, setBusy] = useState(false);
  const [layers, setLayers] = useState(8);
  const [view, setView] = useState<"section" | "iso">("section");
  const [filter, setFilter] = useState<LayerViewFilter>(emptyFilter);
  const [coilRequest, setCoilRequest] = useState("8-turn 4-layer planar transformer with 0.2mm trace width");
  const [note, setNote] = useState<string | null>(null);

  const load = useCallback(async () => {
    setError(null);
    try {
      const data = await client.readJson<BoardStackup>(projectId, BOARD_STACKUP_PATH);
      setStackup(data);
      setMissing(false);
      setLayers(data.copper.length);
    } catch {
      setStackup(null);
      setMissing(true);
    }
  }, [client, projectId]);

  useEffect(() => {
    void load();
  }, [load, project.data?.updatedAt]);

  const compat = stackup ? kicadCompatibility(stackup) : null;
  const groups = stackup ? groupCopperLayers(stackup) : [];
  const listed = stackup ? visibleCopper(stackup, { ...filter, isolated: null, hidden: new Set() }) : [];
  const drawing = useMemo(() => {
    if (!stackup) return "";
    return view === "iso" ? stackupIsometricSvg(stackup, filter) : stackupCrossSectionSvg(stackup, filter);
  }, [stackup, filter, view]);

  const run = async (name: string, args: Record<string, unknown>) => {
    setBusy(true);
    setError(null);
    setNote(null);
    try {
      const res = await client.callTool(name, { projectId, ...args });
      const payload = (res.result && typeof res.result === "object" ? res.result : res) as Record<string, unknown>;
      const text = typeof payload["text"] === "string" ? payload["text"] : `${name} finished`;
      setNote(text);
      await load();
      await project.refetch();
    } catch (err) {
      setError(err instanceof Error ? err.message : String(err));
    } finally {
      setBusy(false);
    }
  };

  const toggleHidden = (index: number) => {
    setFilter((prev) => {
      const hidden = new Set(prev.hidden);
      if (hidden.has(index)) hidden.delete(index);
      else hidden.add(index);
      return { ...prev, hidden, isolated: null };
    });
  };

  return (
    <div className="fd-stackup" data-testid="stackup-panel">
      <aside aria-label="Copper stackup">
        <header>
          <strong>Stackup</strong>
          <span>{stackup ? `${stackup.copper.length} layers` : missing ? "none yet" : "…"}</span>
        </header>
        <label className="fd-stackup-count">
          Copper layers
          <input
            type="number"
            min={1}
            max={NATIVE_COPPER_LAYER_LIMIT}
            value={layers}
            onChange={(event) => setLayers(Math.min(NATIVE_COPPER_LAYER_LIMIT, Math.max(1, Number(event.target.value) || 1)))}
          />
        </label>
        <div className="fd-stackup-actions">
          <Button size="sm" disabled={busy} onClick={() => void run("stackup_edit", { action: "set", layers })}>
            {stackup ? "Update" : "Create"} stackup
          </Button>
          <Button size="sm" variant="ghost" disabled={busy || !stackup} onClick={() => void run("stackup_edit", { action: "validate" })}>
            Validate
          </Button>
        </div>
        <div className="fd-preview-side" role="group" aria-label="Layer groups">
          {GROUPS.map((group) => (
            <Button
              key={group.id}
              size="sm"
              variant={filter.group === group.id ? "primary" : "ghost"}
              aria-pressed={filter.group === group.id}
              onClick={() => setFilter((prev) => ({ ...prev, group: group.id, isolated: null }))}
            >
              {group.label}
              {stackup ? ` ${groups.find((g) => g.role === group.id)?.layers.length ?? 0}` : ""}
            </Button>
          ))}
        </div>
        <div className="fd-stackup-actions">
          <Button size="sm" variant="ghost" onClick={() => setFilter(emptyFilter())}>
            Show all
          </Button>
        </div>
        <div className="fd-stackup-list">
          {listed.map((layer) => {
            const hidden = filter.hidden.has(layer.index);
            const isolated = filter.isolated === layer.index;
            return (
              <label key={layer.index} data-role={layer.role} data-hidden={hidden || undefined} data-isolated={isolated || undefined}>
                <input type="checkbox" checked={!hidden} onChange={() => toggleHidden(layer.index)} />
                <span className={`fd-layer-swatch fd-role-${layer.role}`} />
                <span>
                  {layer.name}
                  <small>
                    {layer.role} · {layer.thicknessUm} µm
                    {layer.kicadName ? ` · ${layer.kicadName}` : " · native"}
                  </small>
                </span>
                <button
                  type="button"
                  className="fd-stackup-isolate"
                  aria-pressed={isolated}
                  onClick={() => setFilter((prev) => ({ ...prev, isolated: isolated ? null : layer.index }))}
                >
                  Isolate
                </button>
              </label>
            );
          })}
        </div>
        {compat && (
          <p className="fd-stackup-compat" data-compatible={compat.kicadCompatible || undefined} role="status">
            {compat.summary}
          </p>
        )}
        <label className="fd-stackup-coil">
          Planar coil
          <textarea rows={3} value={coilRequest} onChange={(event) => setCoilRequest(event.target.value)} />
        </label>
        <div className="fd-stackup-actions">
          <Button size="sm" disabled={busy} onClick={() => void run("coil_generate", { request: coilRequest })}>
            Generate coil
          </Button>
          <Button
            size="sm"
            variant="ghost"
            disabled={busy || !stackup}
            onClick={() => void run("board_export", { target: "gerbers" })}
          >
            Export Gerbers
          </Button>
        </div>
        {busy && <Spinner />}
        {note && <p className="fd-stackup-note">{note}</p>}
        {error && <p className="fd-stackup-error">{error}</p>}
      </aside>
      <div className="fd-stackup-stage">
        <div className="fd-preview-side" role="group" aria-label="Stackup view">
          <Button size="sm" variant={view === "section" ? "primary" : "ghost"} aria-pressed={view === "section"} onClick={() => setView("section")}>
            2D section
          </Button>
          <Button size="sm" variant={view === "iso" ? "primary" : "ghost"} aria-pressed={view === "iso"} onClick={() => setView("iso")}>
            3D stack
          </Button>
        </div>
        {stackup ? (
          <div className="fd-stackup-drawing" dangerouslySetInnerHTML={{ __html: drawing }} />
        ) : (
          <p className="fd-preview-notice">Create a stackup to see the 2D/3D layer view. Up to {NATIVE_COPPER_LAYER_LIMIT} copper layers.</p>
        )}
      </div>
    </div>
  );
}

export function defaultStackupPreview(layers: number): BoardStackup {
  return defaultStackup(layers);
}
