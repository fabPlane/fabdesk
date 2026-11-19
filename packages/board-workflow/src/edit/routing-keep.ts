/** Router boundary for an edit's complete keep record. No persisted rules are rewritten. */
import { readFile } from "node:fs/promises";
import { join } from "node:path";
import type { EditLedger } from "./contract";
import { classWidthFloors } from "./width-rules";
import { krtPatternMatches, krtWidthArgs } from "./width-args";
import { EDIT_NECKDOWN_LENGTH_MM } from "../lastmile/plans";
import type { PlanStage } from "../layout/plan";
import { pairRoutingOverlay, pairCopperLayers } from "./pairs";
import type { Requirements } from "../requirements";

export async function readRoutingKeep(dir: string, stem: string) {
  let ledger: EditLedger;
  try {
    ledger = JSON.parse(await readFile(join(dir, "edit.json"), "utf8"));
  } catch (e) {
    if ((e as NodeJS.ErrnoException).code === "ENOENT") return null;
    throw e;
  }
  // Older ledgers predate recorded pair layers. Recover only from the immutable baseline;
  // the working candidate may already have been ripped or routed on different layers.
  if (ledger.scope?.pairs?.some(p => !p.layers?.length)) {
    const before = await readFile(join(dir, "before", `${stem}.kicad_pcb`), "utf8").catch(e => {
      if ((e as NodeJS.ErrnoException).code === "ENOENT") return null;
      throw e;
    });
    if (before) for (const p of ledger.scope.pairs) if (!p.layers?.length) p.layers = pairCopperLayers(before, p);
  }
  const widths = ledger.scope?.repair_widths ?? {};
  return { ledger, rules: await classWidthFloors(dir, stem, Object.keys(widths)) };
}
export type RoutingKeep = NonNullable<Awaited<ReturnType<typeof readRoutingKeep>>>;

/** One capability adapter for KRT and all last-mile fill engines. Unexpressible budgets stay visible. */
export function adaptRoutingKeep(
  keep: RoutingKeep | null,
  router: string,
  req: Requirements,
  stage?: PlanStage,
  connect?: { net: string; width?: number | undefined },
) {
  if (!keep)
    return { req, pairs: [], stages: stage ? [stage] : [], perNet: [], notices: [] as string[] };
  const { ledger, rules } = keep;
  const scope = ledger.scope;
  const pairs = (scope?.pairs ?? []).filter(
    (p) => scope?.nets.includes(p.p) || scope?.nets.includes(p.n),
  );
  const widths = Object.fromEntries(
    Object.entries(scope?.repair_widths ?? {}).map(([net, w]) => [
      net,
      {
        width: Math.max(
          ledger.plan?.allow_narrower?.nets.includes(net) ? 0 : w.width,
          rules[net] ?? 0,
        ),
        floor: Math.max(ledger.plan?.allow_narrower?.nets.includes(net) ? 0 : w.minimum, 0),
      },
    ]),
  );
  const neck = scope?.neck_allowance_mm ?? EDIT_NECKDOWN_LENGTH_MM;
  const notices = [
    `${router}: removed narrow-length budgets cannot be expressed by this router; the edit check measures the saved budgets and ${neck} mm terminal allowance.`,
  ];
  if (router !== "krt")
    notices.push(
      `${router}: separate trunk/floor, neck allowance, pair dimensions and frozen-net selectors are not supported by the fill interface; edit proof checks the result. Use KRT or board_edit draw to control these rules.`,
    );
  if (connect?.width !== undefined)
    notices.push(
      `krt: connect requests ${connect.width} mm on ${connect.net}; saved width and floor remain in the edit proof (use allow_narrower with reason to accept narrowing).`,
    );
  if (router === "krt" && pairs.length)
    notices.push(
      "krt: pair stages use saved pair dimensions; separate member floors in route_diff are unavailable, so edit proof checks them.",
    );
  if (router === "krt")
    notices.push(
      `krt: saved floors ${
        Object.entries(widths)
          .map(([n, w]) => `${n} >= ${w.floor} mm`)
          .join(", ") || "project defaults"
      }; if connections remain blocked at these floors, use board_edit mode proof draw {tracks:[{net,layer,points,width}]} or allow_narrower {nets:[names],reason:"..."} on the candidate.`,
    );
  if (connect && !scope?.nets.includes(connect.net))
    notices.push(
      `krt: ${connect.net} is frozen outside this edit scope; add also_change {nets:["${connect.net}"],reason:"..."} in board_edit mode proof to authorize it before connecting.`,
    );
  const perNet = Object.entries(widths).map(([net, w]) => ({ net, widthMm: w.width }));
  let stages = stage ? [stage] : [];
  if (router === "krt" && stage && ["route", "route_diff", "route_planes"].includes(stage.tool)) {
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
    const selected = (scope?.nets ?? []).filter((n) =>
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
        if (name.startsWith("--") && flag.startsWith(name)) {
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
      stages = [...groups].map(([floor, nets]) => {
        let a = [...base];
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
        ? [{ ...stage, args: [...base, "--nets", ...selected.map(exact)] }]
        : [];
  }
  return { req: pairRoutingOverlay(req, pairs), pairs, stages, perNet, notices };
}
