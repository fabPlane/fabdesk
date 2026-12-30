import { useEffect, useMemo, useRef, useState, type ReactNode } from "react";
import { CAM_MACHINES, camMachine, type CamMachineProfile } from "@fabdesk/protocol";
import { useCoreClient, useProject, useProjectText } from "@fabdesk/client-core";
import { Button, Spinner } from "../components/ui";
import {
  DEFAULT_PCB_MILL_FORM,
  PCB_LAYERS,
  drawPcbSide,
  formCutWidth,
  formFromSettings,
  layerColor,
  parsePcbMillJob,
  parsePcbMillModel,
  pcbJobPrefix,
  settingsFromForm,
  type PcbLayer,
  type PcbMillForm,
  type PcbPreviewModel,
} from "./pcb-mill-model";

/** Project-bound PCB milling panel: machine profile, settings, `cam_pcb_mill`, and the toolpath preview. */
export function PcbMillPanel({ projectId }: { projectId: string | null }) {
  const client = useCoreClient();
  const project = useProject(projectId);
  const prefix = pcbJobPrefix(project.data?.files ?? []);
  const toolpaths = useProjectText(projectId, prefix ? `${prefix}toolpaths.json` : null);
  const model = useMemo(() => parsePcbMillModel(toolpaths.data), [toolpaths.data]);
  const jobText = useProjectText(projectId, prefix ? `${prefix}job.json` : null);
  const [machineId, setMachineId] = useState<string>(CAM_MACHINES[0]!.id);
  const [form, setFormState] = useState<PcbMillForm>(DEFAULT_PCB_MILL_FORM);
  const [running, setRunning] = useState(false);
  const [error, setError] = useState<string | null>(null);
  // Start from the saved job's values until the person edits the form.
  const edited = useRef(false);
  useEffect(() => {
    const saved = parsePcbMillJob(jobText.data);
    if (!saved || edited.current) return;
    setFormState(formFromSettings(saved.settings));
    if (saved.machine && camMachine(saved.machine)) setMachineId(saved.machine);
  }, [jobText.data]);
  const setForm = (f: PcbMillForm) => {
    edited.current = true;
    setFormState(f);
  };
  if (!projectId) return null;
  const generate = async () => {
    setRunning(true);
    setError(null);
    try {
      await client.callTool("cam_pcb_mill", { projectId, machine: machineId, settings: settingsFromForm(form) });
      await project.refetch();
      await toolpaths.refetch();
      await jobText.refetch();
    } catch (e) {
      setError(e instanceof Error ? e.message : String(e));
    } finally {
      setRunning(false);
    }
  };
  return (
    <PcbMillView
      machines={CAM_MACHINES}
      machineId={machineId}
      onMachine={setMachineId}
      form={form}
      onForm={setForm}
      model={model}
      running={running}
      error={error}
      onGenerate={() => void generate()}
    />
  );
}

export type PcbMillViewProps = {
  machines: readonly CamMachineProfile[];
  machineId: string;
  onMachine: (id: string) => void;
  form: PcbMillForm;
  onForm: (f: PcbMillForm) => void;
  model: PcbPreviewModel | null;
  running: boolean;
  error: string | null;
  onGenerate: () => void;
  initialSide?: "top" | "bottom";
};

export function PcbMillView(props: PcbMillViewProps) {
  const { machines, machineId, onMachine, form, onForm, model, running, error, onGenerate } = props;
  const machine = camMachine(machineId) ?? machines[0]!;
  const set = <K extends keyof PcbMillForm>(k: K, v: PcbMillForm[K]) => onForm({ ...form, [k]: v });
  return (
    <section className="m-4 rounded-xl border border-border bg-panel p-4" data-testid="pcb-mill-panel" aria-label="PCB milling">
      <div className="mb-3 flex flex-wrap items-baseline justify-between gap-2">
        <h3 className="text-sm font-medium">PCB milling — 2-layer</h3>
        <p className="text-xs text-muted">G-code files only. Verify on the machine before running; nothing is sent to the mill.</p>
      </div>
      <div className="grid gap-4 lg:grid-cols-[18rem_minmax(0,1fr)]">
        <div className="flex flex-col gap-3 text-xs">
          <Field label="Machine">
            <select
              aria-label="Machine profile"
              className="w-full rounded-md border border-border bg-panel-2 px-2 py-1.5 text-sm"
              value={machine.id}
              onChange={(e) => onMachine(e.target.value)}
            >
              {machines.map((m) => (
                <option key={m.id} value={m.id}>
                  {m.label}
                </option>
              ))}
            </select>
          </Field>
          <MachineFacts machine={machine} />
          <Field label="Isolation tool">
            <div className="flex gap-1" role="radiogroup" aria-label="Isolation tool">
              {(["vbit", "endmill"] as const).map((k) => (
                <Chip key={k} on={form.toolKind === k} onClick={() => set("toolKind", k)}>
                  {k === "vbit" ? "V-bit" : "End mill"}
                </Chip>
              ))}
            </div>
          </Field>
          {form.toolKind === "vbit" ? (
            <div className="grid grid-cols-2 gap-2">
              <Num label="Angle °" value={form.vbitAngleDeg} step={5} onChange={(v) => set("vbitAngleDeg", v)} />
              <Num label="Tip mm" value={form.vbitTipMm} step={0.05} onChange={(v) => set("vbitTipMm", v)} />
            </div>
          ) : (
            <Num label="Diameter mm" value={form.endmillMm} step={0.05} onChange={(v) => set("endmillMm", v)} />
          )}
          <div className="grid grid-cols-3 gap-2">
            <Num label="Depth mm" value={form.depthMm} step={0.01} onChange={(v) => set("depthMm", v)} />
            <Num label="Passes" value={form.passes} step={1} onChange={(v) => set("passes", Math.max(1, Math.round(v)))} />
            <Num label="Overlap %" value={form.overlapPct} step={5} onChange={(v) => set("overlapPct", v)} />
          </div>
          <p className="text-muted">Cut width {formCutWidth(form).toFixed(3)} mm at {form.depthMm} mm.</p>
          <div className="grid grid-cols-2 gap-2">
            <Num label="Rivet Ø mm" value={form.rivetOdMm} step={0.1} onChange={(v) => set("rivetOdMm", v)} />
            <Num label="Tabs" value={form.tabs} step={1} onChange={(v) => set("tabs", Math.max(0, Math.round(v)))} />
          </div>
          <Field label="Flip axis">
            <div className="flex gap-1" role="radiogroup" aria-label="Flip axis">
              <Chip on={form.flipAxis === "x"} onClick={() => set("flipAxis", "x")}>Left ↔ right</Chip>
              <Chip on={form.flipAxis === "y"} onClick={() => set("flipAxis", "y")}>Front ↔ back</Chip>
            </div>
          </Field>
          <Field label="Auto-level">
            <select
              aria-label="Auto-level"
              className="w-full rounded-md border border-border bg-panel-2 px-2 py-1.5 text-sm"
              value={form.autoLevel}
              onChange={(e) => set("autoLevel", e.target.value as PcbMillForm["autoLevel"])}
            >
              <option value="controller">In Makera Controller (recommended)</option>
              <option value="in_file">In the file (M495, wireless probe)</option>
              <option value="off">Off</option>
            </select>
          </Field>
          <Button variant="primary" size="sm" disabled={running} onClick={onGenerate}>
            {running ? <Spinner /> : null} {model ? "Regenerate G-code" : "Generate G-code"}
          </Button>
          {error ? (
            <p className="text-danger" role="alert">
              {error}
            </p>
          ) : null}
        </div>
        {model ? <PcbMillPreview model={model} {...(props.initialSide ? { initialSide: props.initialSide } : {})} /> : <EmptyPreview />}
      </div>
    </section>
  );
}

function MachineFacts({ machine }: { machine: CamMachineProfile }) {
  return (
    <dl className="grid grid-cols-[auto_1fr] gap-x-3 gap-y-1 rounded-lg bg-panel-2 p-2 text-[11px]" data-testid="machine-facts">
      <dt className="text-muted">Work area</dt>
      <dd>
        {machine.workAreaMm.x} × {machine.workAreaMm.y} × {machine.workAreaMm.z} mm
      </dd>
      <dt className="text-muted">Spindle</dt>
      <dd>
        {machine.spindleRpm.min.toLocaleString("en-US")}–{machine.spindleRpm.max.toLocaleString("en-US")} rpm
      </dd>
      <dt className="text-muted">Collet</dt>
      <dd>{machine.colletMm === 3.175 ? "1/8 in (3.175 mm)" : `${machine.colletMm} mm`}</dd>
      <dt className="text-muted">Tool change</dt>
      <dd>{machine.atc ? "automatic" : "manual — M6 pauses for each bit"}</dd>
      <dt className="text-muted">Dialect</dt>
      <dd>mm only, ends with M2, no G28</dd>
    </dl>
  );
}

export function PcbMillPreview({ model, initialSide }: { model: PcbPreviewModel; initialSide?: "top" | "bottom" }) {
  const sides = model.sides.map((s) => s.side);
  const [side, setSide] = useState<"top" | "bottom">(initialSide && sides.includes(initialSide) ? initialSide : sides[0] ?? "top");
  const [layers, setLayers] = useState<Set<PcbLayer>>(() => new Set(PCB_LAYERS.map((l) => l.id)));
  const drawing = drawPcbSide(model, side, layers);
  const toggle = (l: PcbLayer) => {
    const next = new Set(layers);
    if (next.has(l)) next.delete(l);
    else next.add(l);
    setLayers(next);
  };
  return (
    <div className="flex min-w-0 flex-col gap-2" data-testid="pcb-mill-preview">
      <div className="flex flex-wrap items-center gap-1 text-xs">
        {sides.map((s) => (
          <Chip key={s} on={side === s} onClick={() => setSide(s)}>
            {s === "top" ? "Top" : "Bottom (flipped)"}
          </Chip>
        ))}
        <span className="mx-1 h-4 w-px bg-border" />
        {PCB_LAYERS.map((l) => (
          <button
            key={l.id}
            type="button"
            aria-pressed={layers.has(l.id)}
            className={`flex items-center gap-1 rounded-md px-2 py-1 ${layers.has(l.id) ? "bg-panel-2" : "opacity-50"}`}
            onClick={() => toggle(l.id)}
          >
            <span className="inline-block h-2.5 w-2.5 rounded-full" style={{ background: l.color }} />
            {l.label}
            <span className="text-muted">{drawing.counts[l.id] || ""}</span>
          </button>
        ))}
      </div>
      <svg
        viewBox={`0 0 ${drawing.width} ${drawing.height}`}
        width="100%"
        className="max-h-[28rem] rounded-lg bg-slate-950"
        role="img"
        aria-label={`Toolpath preview, ${side}`}
      >
        <rect x={drawing.stock.x} y={drawing.stock.y} width={drawing.stock.w} height={drawing.stock.h} fill="#3f2d14" stroke="#a16207" strokeWidth={1} />
        <path d={drawing.copper} fill="#b45309" fillOpacity={0.55} fillRule="evenodd" />
        <path d={drawing.board} fill="none" stroke="#e2e8f0" strokeWidth={1} strokeDasharray="5 4" />
        <line {...drawing.flipLine} stroke="#a3e635" strokeWidth={1} strokeDasharray="2 5" opacity={0.8} />
        {drawing.paths.map((p) => (
          <path key={p.key} d={p.d} fill="none" stroke={layerColor(p.layer)} strokeWidth={p.width} strokeLinejoin="round" />
        ))}
        {drawing.tabs ? <path d={drawing.tabs} fill="none" stroke="#f8fafc" strokeWidth={5} strokeLinecap="round" opacity={0.85} /> : null}
        {drawing.holes.map((h) =>
          h.pin ? (
            <circle key={h.key} cx={h.cx} cy={h.cy} r={h.r} fill="none" stroke={layerColor(h.layer)} strokeWidth={2} />
          ) : (
            <circle key={h.key} cx={h.cx} cy={h.cy} r={h.r} fill={layerColor(h.layer)} fillOpacity={0.9} />
          ),
        )}
      </svg>
      <p className="text-[11px] text-muted">
        {model.machine.label} · blank {model.stock.w} × {model.stock.h} × {model.stock.thicknessMm} mm · X0 Y0 at the front-left corner ·
        green dashes: flip line{side === "bottom" ? " · bottom shown mirrored, as cut after the flip; rings: registration pins; white: cutout tabs" : ""}
      </p>
      <ol className="grid gap-1 text-xs" aria-label="G-code files in run order">
        {model.files.map((f) => (
          <li key={f.name} className="flex gap-2 rounded-md bg-panel-2 px-2 py-1">
            <code className="text-accent">{f.name}</code>
            <span>{f.title}</span>
            <span className="ml-auto text-muted">{f.side}</span>
          </li>
        ))}
      </ol>
      {model.warnings.length ? (
        <ul className="list-disc pl-5 text-xs text-warning" aria-label="Check before cutting">
          {model.warnings.map((w) => (
            <li key={w}>{w}</li>
          ))}
        </ul>
      ) : null}
    </div>
  );
}

function EmptyPreview() {
  return (
    <div className="flex min-h-48 items-center justify-center rounded-lg border border-dashed border-border p-6 text-center text-xs text-muted">
      Generate to see isolation, drills, via rivets, registration holes and the cutout for each side.
    </div>
  );
}

function Field({ label, children }: { label: string; children: ReactNode }) {
  return (
    <label className="flex flex-col gap-1">
      <span className="text-muted">{label}</span>
      {children}
    </label>
  );
}

function Num({ label, value, step, onChange }: { label: string; value: number; step: number; onChange: (v: number) => void }) {
  return (
    <label className="flex flex-col gap-1">
      <span className="text-muted">{label}</span>
      <input
        type="number"
        className="w-full rounded-md border border-border bg-panel-2 px-2 py-1 text-sm"
        value={value}
        step={step}
        onChange={(e) => {
          const v = Number(e.target.value);
          if (Number.isFinite(v)) onChange(v);
        }}
      />
    </label>
  );
}

function Chip({ on, onClick, children }: { on: boolean; onClick: () => void; children: ReactNode }) {
  return (
    <button
      type="button"
      role="radio"
      aria-checked={on}
      className={`rounded-md px-2 py-1 text-xs ${on ? "bg-accent text-accent-fg" : "bg-panel-2"}`}
      onClick={onClick}
    >
      {children}
    </button>
  );
}

/** Collapsed by default; opens on its own once the project has a PCB milling job. */
export function PcbMillSection({ projectId }: { projectId: string | null }) {
  const project = useProject(projectId);
  const hasJob = pcbJobPrefix(project.data?.files ?? []) !== null;
  if (!projectId) return null;
  return (
    <details className="group" open={hasJob} data-testid="pcb-mill-section">
      <summary className="mx-4 mt-3 cursor-pointer select-none text-xs text-muted">PCB milling (Makera Carvera Air)</summary>
      <PcbMillPanel projectId={projectId} />
    </details>
  );
}
