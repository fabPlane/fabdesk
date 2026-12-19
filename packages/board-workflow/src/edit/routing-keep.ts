/** Router boundary for an edit's complete keep record. No persisted rules are rewritten. */
import { copperItems } from "./copper-items";
import { recordMeasuredWidths, pairWidthFacts } from "./repair-width";
import { EDIT_NECKDOWN_LENGTH_MM } from "../lastmile/plans";
import { readEditLedger } from "./ledger";
import { readFile } from "node:fs/promises";
import { join } from "node:path";
import { scopeNets, type EditLedger } from "./measurements";
import { classWidthFloors } from "./width-rules";
import { krtPatternMatches, krtWidthArgs } from "./width-args";
import type { PlanStage } from "../layout/plan";
import { pairRoutingOverlay, pairCopperLayers, identifyEditPairs } from "./pairs";
import { parseBoard } from "../board";
import { signalLayers } from "../layout/plan";
import type { OperationInputs } from "../operation-input-types";

export interface RoutingKeep {
  ledger: EditLedger;
  /** Snapshot for receipt-free native routing, never written as an edit receipt. */
  currentBoard?: string;
  rules: Record<string, number>;
  baselineWidths?: import("./repair-width").MeasuredWidths;
  /** Current terminal layers, separate from immutable copper history. */
  padLayers?: Record<string, string[]>;
  padLayerSets?: Record<string, string[][]>;
}
/** pcbName accepts the pipeline's relative board path; extensionless stems remain supported. */
export async function readRoutingKeep(dir: string, pcbName: string): Promise<RoutingKeep | null> {
  const pcb = pcbName.endsWith(".kicad_pcb") ? pcbName : `${pcbName}.kicad_pcb`;
  const stem = pcb.slice(0, -".kicad_pcb".length);
  let ledger = await readEditLedger(dir);
  const current = await readFile(join(dir, pcb), "utf8").catch((e: NodeJS.ErrnoException) => {
    if (e.code === "ENOENT") return null;
    throw e;
  });
  const hasReceipt = !!ledger;
  if (!ledger) {
    if (!current) return null;
    const board = parseBoard(current);
    const nets = [...new Set([...copperItems(current).keys(), ...board.pads.map(p => p.net)])];
    const measured = recordMeasuredWidths(current, current, nets, EDIT_NECKDOWN_LENGTH_MM);
    for (const width of Object.values(measured)) width.source = "current_board";
    // An in-memory routing context only; no edit receipt or project rule is written.
    ledger = { plan: {}, scope: {version: 1, nets, measured_widths: measured, pairs: identifyEditPairs(current)} } as EditLedger;
  }
  // Older ledgers predate recorded pair layers. Recover only from the immutable baseline;
  // the working candidate may already have been ripped or routed on different layers.
  if (hasReceipt && ledger.scope?.pairs?.some((p) => !p.layers?.length)) {
    const before = await readFile(join(dir, "before", pcb), "utf8").catch((e) => {
      if ((e as NodeJS.ErrnoException).code === "ENOENT") return null;
      throw e;
    });
    if (before)
      for (const p of ledger.scope.pairs)
        if (!p.layers?.length) p.layers = pairCopperLayers(before, p);
  }
  const before = await readFile(join(dir, "before", pcb), "utf8").catch((e: NodeJS.ErrnoException) => {
    if (e.code === "ENOENT") return null;
    throw e;
  });
  const baselineWidths = !hasReceipt ? ledger.scope!.measured_widths! : before ? recordMeasuredWidths(before, before, [...copperItems(before).keys()], EDIT_NECKDOWN_LENGTH_MM) : {};
  const widths = ledger.scope?.measured_widths ?? ledger.scope?.repair_widths ?? {};
  const padLayers: Record<string, string[]> = {};
  const padLayerSets: Record<string, string[][]> = {};
  if (current) {
    const board = parseBoard(current);
    for (const pad of board.pads) {
      const layers = pad.layers.flatMap((l) =>
        l === "*.Cu" ? board.copperLayers : l.endsWith(".Cu") ? [l] : [],
      );
      padLayers[pad.net] = [...new Set([...(padLayers[pad.net] ?? []), ...layers])];
      (padLayerSets[pad.net] ??= []).push(layers);
    }
  }
  return {
    ledger,
    ...(!hasReceipt && current ? {currentBoard: current} : {}),
    baselineWidths,
    padLayers,
    padLayerSets,
    rules: await classWidthFloors(dir, stem, Object.keys(widths)),
  };
}

/** One capability adapter for KRT and all last-mile fill engines. Unexpressible budgets stay visible.
 * Native rip/tighten consumers use router="native" without a stage: `.pairs` is hydrated and scope-filtered,
 * and `.req` carries owner-first pair rules plus current terminal layers. No ledger is persisted.
 */
export function adaptRoutingKeep(
  keep: RoutingKeep | null,
  router: string,
  req: OperationInputs,
  stage?: PlanStage,
  connect?: { movable_nets?: string[] | undefined; net: string; width?: number | undefined },
  selectedNets: string[] = [],
) {
  // Retired requirement-file callers retain their own routing contract. Real board_route
  // uses native project inputs and takes its defaults from the sampled saved board.
  if (keep?.currentBoard && req.acceptance?.schema !== "KiCad project inputs") keep = null;
  if (!keep && connect && stage) keep = { ledger: {scope: {nets: [connect.net]}, plan: {}} as EditLedger, rules: {} };
  if (!keep)
    return { req, pairs: [], stages: stage ? [stage] : [], perNet: [], notices: [] as string[] };
  const { ledger } = keep;
  const native = req.acceptance?.schema === "KiCad project inputs";
  const rules = native ? {} as Record<string,number> : keep.rules;
  const scope = ledger.scope;
  const recordedPairs = keep.currentBoard ? identifyEditPairs(keep.currentBoard, req) : scope?.pairs ?? [];
  // the nets this stage may route: the edit's, plus a net the agent names in connect (its choice, measured by the proof)
  const nets = [...new Set([...scopeNets(ledger), ...(connect ? [connect.net, ...(connect.movable_nets ?? [])] : []), ...selectedNets])];
  const pairs = recordedPairs.filter((p) => nets.includes(p.p) || nets.includes(p.n)).map(p=>{
    if (req.acceptance?.schema !== "KiCad project inputs" && !scope?.requirement_nets?.some(n=>n===p.p || n===p.n)) return p;
    const rule = Object.entries(req.acceptance.net_classes.classes).find(([,c])=>c.pairs?.some(([a,b])=>[a,b].includes(p.p)&&[a,b].includes(p.n)));
    if (!rule) return {...p,w:0,gap:0,neck_w:0,reach:0,...(req.acceptance.schema === "KiCad project inputs" ? {limits:{},limits_derived:false} : {})};
    const saved = [p.p,p.n].map(n => scope?.requested_widths?.[n]?.width ?? scope?.measured_widths?.[n]?.width ?? keep.baselineWidths?.[n]?.width).filter((w): w is number => w !== undefined);
    const [name,c] = rule, w=(connect && [p.p,p.n].includes(connect.net) ? connect.width : undefined) ?? (saved.length ? Math.max(...saved) : c.diff_pair_width ?? 0), gap=c.diff_pair_gap ?? 0;
    const minima = [p.p,p.n].map(n => scope?.measured_widths?.[n]?.minimum ?? keep.baselineWidths?.[n]?.minimum).filter((m): m is number => m !== undefined);
    const neckWidth = connect?.width !== undefined && [p.p,p.n].includes(connect.net) ? connect.width : minima.length ? Math.min(...minima) : w;
    return {...p,w,gap,neck_w:neckWidth,reach:(w+gap)*1.25,rule_class:name,
      ...(req.acceptance.schema === "KiCad project inputs" ? {limits:{...(c.intra_pair_skew_max_mm !== undefined ? {skew_max_mm:c.intra_pair_skew_max_mm} : {})},limits_derived:false,limits_basis:"native project constraint or explicit target"} : {})};
  });
  const candidateWidthNets =
    req.acceptance?.schema === "KiCad project inputs"
      ? nets
      : [
          ...new Set([
            ...Object.keys(scope?.repair_widths ?? {}).filter(
              (n) => !scope?.requirement_nets?.includes(n),
            ),
            ...Object.keys(scope?.measured_widths ?? {}),
            ...Object.keys(scope?.requested_widths ?? {}),
            ...Object.keys(keep.baselineWidths ?? {}),
            ...(connect ? [connect.net] : []),
          ]),
        ];
  const widths = Object.fromEntries(candidateWidthNets.flatMap(net => {
    const c=Object.values(req.acceptance?.net_classes?.classes ?? {}).find(c=>c.nets?.includes(net));
    const measured = scope?.measured_widths?.[net] ?? keep.baselineWidths?.[net];
    const legacy = !native ? scope?.repair_widths?.[net] : undefined;
    const allowed=ledger.plan?.allow_narrower?.nets.includes(net);
    const requested = scope?.requested_widths?.[net]?.width;
    const width=connect?.net===net && connect.width!==undefined ? connect.width : requested ?? (allowed ? undefined : measured?.width) ?? c?.track_width ?? (legacy ? Math.max(allowed ? 0 : legacy.width,rules[net] ?? 0) : rules[net]);
    const floor=connect?.net===net && connect.width!==undefined ? connect.width : requested !== undefined ? requested : measured && !allowed ? measured.minimum : legacy ? Math.max(allowed ? 0 : legacy.minimum,0) : width;
    return width===undefined ? [] : [[net,{width,floor:floor ?? width}]];
  }));
  const neck = scope?.neck_allowance_mm ?? EDIT_NECKDOWN_LENGTH_MM;
  const notices: string[] = pairWidthFacts({...keep.baselineWidths, ...scope?.measured_widths}, req);
  if (connect?.width !== undefined)
    notices.push(`krt: connect requests ${connect.width} mm on ${connect.net}.`);
  const perNet = Object.entries(widths).map(([net, w]) => ({ net, widthMm: w.width }));
  let stages = stage ? [stage] : [];
  if (router === "krt" && stage && ["route", "route_diff"].includes(stage.tool)) {
    // Resolve the stage's selectors first, then partition only those nets. Every partition is disjoint:
    // a global KRT floor can never widen another net or leave a saved net in an unrestricted stage.
    const args = stage.args ?? [];
    const base: string[] = [];
    let selectors = ["*"];
    for (let i = 0; i < args.length; i++) {
      const token = args[i]!;
      if (token.startsWith("--nets=")) selectors = [token.slice(7)];
      else if (token === "--nets") {
        selectors = [];
        while (i + 1 < args.length && !args[i + 1]!.startsWith("--")) selectors.push(args[++i]!);
      } else base.push(token);
    }
    const selected = nets.filter((n) =>
      connect
        ? n === connect.net
        : selectors.some((s) => !s.startsWith("!") && krtPatternMatches(s, n)) &&
          !selectors.some((s) => s.startsWith("!") && krtPatternMatches(s.slice(1), n)),
    );
    const exact = (n: string) =>
      n.replace(/[\[?*]/g, (c) => (c === "[" ? "[[]" : `[${c}]`)).replace(/^-/, "[-]");
    const set = (input: string[], flag: string, value: number) => {
      const out: string[] = [];
      for (let i = 0; i < input.length; i++) {
        const token = input[i]!;
        const name = token.split("=")[0]!;
        if (name !== "--" && name.startsWith("--") && flag.startsWith(name)) {
          if (!token.includes("=")) i++;
        } else out.push(token);
      }
      return [...out, flag, String(value)];
    };
    if (stage.tool === "route") {
      const groups = new Map<number, string[]>();
      for (const net of selected) {
        const floor =
          connect?.width !== undefined && connect.net === net
            ? Math.min(connect.width, widths[net]?.floor ?? connect.width)
            : (widths[net]?.floor ?? rules[net] ?? 0);
        groups.set(floor, [...(groups.get(floor) ?? []), net]);
      }
      // Wide, high-floor nets have fewer feasible corridors. Route them before signals;
      // a later floor partition must not re-route these nets at its own global floor.
      stages = [...groups]
        .sort(([a], [b]) => b - a)
        .map(([floor, nets]) => {
          let a: string[] = [];
          const ripVictims = new Set<string>();
          // Explicit victims may only belong to this floor partition. Implicit pre-existing
          // victims are disabled below; KRT resolves their width using the current run's floor.
          for (let i = 0; i < base.length; i++) {
            const token = base[i]!;
            if (token === "--rip-existing-nets" || token.startsWith("--rip-existing-nets=")) {
              const patterns = token.includes("=") ? [token.slice(token.indexOf("=") + 1)] : [];
              if (!token.includes("="))
                while (i + 1 < base.length && !base[i + 1]!.startsWith("--"))
                  patterns.push(base[++i]!);
              const victims = nets.filter(
                (n) =>
                  patterns.some((p) => !p.startsWith("!") && krtPatternMatches(p, n)) &&
                  !patterns.some((p) => p.startsWith("!") && krtPatternMatches(p.slice(1), n)),
              );
              for (const victim of victims) ripVictims.add(victim);
            } else a.push(token);
          }
          // 20 is the successful controlled-rip budget from the recorded investigation;
          // keep it bounded independently of the number of encountered blocker nets.
          for (const victim of connect?.movable_nets ?? []) ripVictims.add(victim);
          if (ripVictims.size) a.push("--rip-existing-nets", ...[...ripVictims].map(exact));
          if (connect?.movable_nets?.length) a = set(a, "--max-ripup", 20);
          a = set(set(a, "--neckdown-length", neck), "--neckdown-taper-length", 0);
          const trunk = Object.fromEntries(
            nets
              .map((n) => [
                n,
                connect?.width !== undefined && connect.net === n
                  ? connect.width
                  : (widths[n]?.width ?? rules[n] ?? 0),
              ])
              .filter(([, w]) => Number(w) > 0),
          );
          a = krtWidthArgs(a, trunk, connect?.width !== undefined ? {} : rules);
          if (floor > 0) a = set(a, "--track-width", floor);
          return {
            ...stage,
            name: `${stage.name}-keep-${floor}`,
            env: {
              ...stage.env,
              KICAD_RIP_PREEXISTING: stage.env?.KICAD_RIP_PREEXISTING ?? "0",
              KICAD_RECONCILE_RIP_ESCALATION: stage.env?.KICAD_RECONCILE_RIP_ESCALATION ?? "0",
              KICAD_FINALIZE_RIP: stage.env?.KICAD_FINALIZE_RIP ?? "0",
            },
            args: [...a, "--nets", ...nets.map(exact)],
            krt_overrides: {
              ...((stage["krt_overrides"] as Record<string, Record<string, number>>) ?? {}),
              single_ended_routing: {
                ...((stage["krt_overrides"] as Record<string, Record<string, number>>)
                  ?.single_ended_routing ?? {}),
                PAD_ENTRY_NECK_MM: neck,
              },
            },
          };
        });
    } else
      stages = selected.length
        ? [
            {
              ...stage,
              env: {
                ...stage.env,
                KICAD_RIP_PREEXISTING: stage.env?.KICAD_RIP_PREEXISTING ?? "0",
                KICAD_RECONCILE_RIP_ESCALATION: stage.env?.KICAD_RECONCILE_RIP_ESCALATION ?? "0",
                KICAD_FINALIZE_RIP: stage.env?.KICAD_FINALIZE_RIP ?? "0",
              },
              args: [...base, "--nets", ...selected.map(exact)],
            },
          ]
        : [];
  }
  if (stage && !stages.length) stages = [{ ...stage, keep_skipped: "nothing selected" }];
  const overlay = pairRoutingOverlay(req, pairs, keep.padLayers);
  if (native) for (const pair of pairs) {
    const c = overlay.acceptance.net_classes.classes[pair.class];
    if (c && pair.w > 0) {
      c.diff_pair_width = pair.w;
      c.neck_min_width_ratio = pair.neck_w / pair.w;
    }
  }
  // Owner policies may forbid a flipped terminal's layer. Explain that conflict instead
  // of generating a route_diff stage KRT cannot enter from its current pads.
  // Native copper operations consume the policy but construct no router stage;
  // routing feasibility must not become a new veto on native repair/measurement.
  for (const p of router === "native" ? [] : pairs) {
    const c = overlay.acceptance.net_classes.classes[p.class];
    if (!c || p.w <= 0 || p.gap <= 0) continue;
    const allowed = [...(c.layers ?? []), ...(c.escape_layers ?? [])].filter((l) =>
      signalLayers(overlay.acceptance).includes(l),
    );
    const terminals = [...(keep.padLayerSets?.[p.p] ?? []), ...(keep.padLayerSets?.[p.n] ?? [])];
    const outside = terminals.filter((ls) => !ls.some((l) => allowed.includes(l))).flat();
    if (outside.length)
      throw new Error(
        `Pair ${p.p}/${p.n} has current pads outside its layer policy (${[...new Set(outside)].join(", ")}); change the footprint side or owner class layers before routing.`,
      );
  }
  for (const st of stages)
    if (st.tool === "route_diff" && !st["keep_skipped"]) {
      const args = st.args ?? [];
      let layers = signalLayers(overlay.acceptance),
        selected: string[] = nets;
      for (let i = 0; i < args.length; i++) {
        const token = args[i]!;
        if (token === "--layers" || token === "-l" || token === "--nets") {
          const values: string[] = [];
          while (i + 1 < args.length && !args[i + 1]!.startsWith("--")) values.push(args[++i]!);
          if (token === "--nets") selected = values;
          else layers = values;
        } else if (token.startsWith("--layers=")) layers = [token.slice(9)];
      }
      for (const n of nets.filter(n => selected.some(pattern => krtPatternMatches(pattern, n))))
        if ((keep.padLayerSets?.[n] ?? []).some((ls) => !ls.some((l) => layers.includes(l))))
          throw new Error(
            `Stage ${st.name}: ${n} has a current pad outside --layers ${layers.join(",")}; include its pad layer in --layers or change the footprint side within the owner policy.`,
          );
    }
  return { req: overlay, pairs, stages, perNet, notices };
}
