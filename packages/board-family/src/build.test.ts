import { expect, test } from "bun:test";
import { readFile } from "node:fs/promises";
import { join } from "node:path";
import { NetlistFile } from "@fabdesk/protocol";
import { computeQualcomm } from "../examples/compute-fmu/blocks/compute";
import { computeFmuFamily } from "../examples/compute-fmu/family";
import { STM32F765VITX_PINS, STM32H743VITX_PINS, STM32H753VITX_PINS } from "../examples/compute-fmu/stm32-lqfp100-pins";
import { buildFamily, buildVariant, comparePinmaps, familyReport, familyReportMarkdown, staleSlots } from "./index";
import type { BlockDef, FamilyDef } from "./index";

const builds = buildFamily(computeFmuFamily);
const byId = (id: string) => builds.find(b => b.variant === id)!;
const variantsDir = join(import.meta.dir, "..", "examples", "compute-fmu", "variants");

test("every variant builds into a netlist file the protocol schema accepts", () => {
  for (const build of builds) {
    expect(build.issues.filter(i => i.severity === "error")).toEqual([]);
    expect(NetlistFile.parse(build.netlistFile)).toEqual(build.netlistFile);
    const refs = build.netlistFile.netlist.components.map(c => c.ref);
    expect(new Set(refs).size).toBe(refs.length);
    const known = new Set(refs);
    for (const net of build.netlistFile.netlist.nets) {
      expect(net.nodes.length).toBeGreaterThan(0);
      for (const node of net.nodes) expect(known.has(node.ref)).toBe(true);
    }
  }
});

test("each pin is on at most one net", () => {
  for (const build of builds) {
    const pins = build.netlistFile.netlist.nets.flatMap(net => net.nodes.map(n => `${n.ref}.${n.pin}`));
    expect(new Set(pins).size).toBe(pins.length);
  }
});

test("the committed example output matches a fresh build", async () => {
  for (const build of builds) {
    const dir = join(variantsDir, build.variant);
    expect(JSON.parse(await readFile(join(dir, "circuit.netlist.json"), "utf8"))).toEqual(build.netlistFile);
    expect(JSON.parse(await readFile(join(dir, "family.lock.json"), "utf8"))).toEqual(build.lock);
  }
  expect(await readFile(join(variantsDir, "README.md"), "utf8")).toBe(familyReportMarkdown(computeFmuFamily, builds));
});

test("swapping the compute module leaves every other slot's parts, references and positions alone", () => {
  const diff = familyReport(computeFmuFamily, builds).differences.find(d => d.variant === "qcs6490-h743")!;
  expect(diff.slots).toEqual(["compute"]);
  expect(diff.addedRefs).toEqual(["U501", "C502", "C503"]);
  expect(diff.changedRefs).toEqual(["J501", "J502"]);
  expect(diff.changedNetsInUnchangedSlots).toEqual([]);
  const rockchip = byId("rk3566-h743");
  const qualcomm = byId("qcs6490-h743");
  for (const slot of ["usb_compute", "usb_fmu", "power", "fmu"]) {
    expect(qualcomm.lock.slots[slot]).toEqual(rockchip.lock.slots[slot]!);
  }
  const position = (b: typeof rockchip, ref: string) => b.netlistFile.board?.placements?.find(p => p.ref === ref)?.position;
  for (const ref of rockchip.lock.slots.fmu!.refs) expect(position(qualcomm, ref)).toEqual(position(rockchip, ref)!);
});

test("swapping the flight controller for a pin-identical part changes one component and no net", () => {
  const diff = familyReport(computeFmuFamily, builds).differences.find(d => d.variant === "rk3566-h753")!;
  expect(diff).toMatchObject({ slots: ["fmu"], addedRefs: [], removedRefs: [], changedRefs: ["U401"], changedNets: [], placementsMoved: 0 });
});

test("pin tables say which flight controllers are drop-in", () => {
  expect(comparePinmaps(STM32H743VITX_PINS, STM32H753VITX_PINS).identical).toBe(true);
  const f765 = comparePinmaps(STM32H743VITX_PINS, STM32F765VITX_PINS);
  expect(f765.identical).toBe(false);
  expect(f765.footprintCompatible).toBe(true);
  expect(f765.renamed).toEqual([
    { pin: "17", from: "PC2_C", to: "PC2" },
    { pin: "18", from: "PC3_C", to: "PC3" },
    { pin: "48", from: "VCAP", to: "VCAP_1" },
    { pin: "73", from: "VCAP", to: "VCAP_2" },
  ]);
});

test("a compute block that exposes 1.8 V logic on the 3.3 V UART is rejected", () => {
  const naive: BlockDef = {
    ...computeQualcomm,
    id: "compute-qualcomm-no-shifter",
    ports: { ...computeQualcomm.ports, uart_tx: { kind: "signal", levelV: 1.8 }, uart_rx: { kind: "signal", levelV: 1.8 } },
  };
  const { interface: _interface, ...slot } = computeFmuFamily.slots.compute!;
  const family: FamilyDef = {
    ...computeFmuFamily,
    slots: { ...computeFmuFamily.slots, compute: { ...slot, options: { naive } } },
    variants: { naive: { title: "naive", select: { fmu: "h743" } } },
  };
  const build = buildVariant(family, "naive");
  expect(build.ok).toBe(false);
  expect(build.issues.filter(i => i.code === "level_mismatch").map(i => i.message)).toEqual([
    'Net "MAVLINK_TO_FMU" joins ports at different logic levels (1.8 V: compute.uart_tx; 3.3 V: fmu.uart_rx)',
    'Net "MAVLINK_TO_COMPUTE" joins ports at different logic levels (3.3 V: fmu.uart_tx; 1.8 V: compute.uart_rx)',
  ]);
});

test("a block missing an interface port cannot fill the slot", () => {
  const { uart_rx: _dropped, ...ports } = computeQualcomm.ports;
  const family: FamilyDef = {
    ...computeFmuFamily,
    slots: { ...computeFmuFamily.slots, compute: { ...computeFmuFamily.slots.compute!, options: { broken: { ...computeQualcomm, ports } } } },
    variants: { broken: { title: "broken", select: { fmu: "h743" } } },
  };
  const issues = buildVariant(family, "broken").issues.filter(i => i.code === "interface_mismatch");
  expect(issues).toHaveLength(1);
  expect(issues[0]!.message).toContain("missing ports uart_rx");
});

test("editing a shared block marks every variant stale; editing one option marks only its users", () => {
  const previous = builds.map(b => b.lock);
  const usb = computeFmuFamily.slots.usb_fmu!.options.default!;
  const editedShared: FamilyDef = {
    ...computeFmuFamily,
    slots: {
      ...computeFmuFamily.slots,
      usb_fmu: { ...computeFmuFamily.slots.usb_fmu!, options: { default: { ...usb, version: "1.1.0", parts: usb.parts.map(p => (p.id === "RCC1" ? { ...p, value: "5.1k 1%" } : p)) } } },
    },
  };
  expect(staleSlots(previous, buildFamily(editedShared).map(b => b.lock)).map(s => `${s.variant}:${s.slot}`)).toEqual([
    "rk3566-h743:usb_fmu",
    "qcs6490-h743:usb_fmu",
    "rk3566-h753:usb_fmu",
  ]);
  const compute = computeFmuFamily.slots.compute!;
  const editedOption: FamilyDef = {
    ...computeFmuFamily,
    slots: { ...computeFmuFamily.slots, compute: { ...compute, options: { ...compute.options, qcs6490: { ...computeQualcomm, version: "0.3.0" } } } },
  };
  expect(staleSlots(previous, buildFamily(editedOption).map(b => b.lock))).toEqual([
    { variant: "qcs6490-h743", slot: "compute", reason: "block_changed", from: "compute-qualcomm-qcs6490-som@0.2.0", to: "compute-qualcomm-qcs6490-som@0.3.0" },
  ]);
  expect(staleSlots(previous, previous)).toEqual([]);
});

test("slots with overlapping reference ranges are rejected", () => {
  const family: FamilyDef = {
    ...computeFmuFamily,
    slots: { ...computeFmuFamily.slots, usb_fmu: { ...computeFmuFamily.slots.usb_fmu!, refBase: 100 } },
  };
  const build = buildVariant(family, "rk3566-h743");
  expect(build.ok).toBe(false);
  expect(build.issues.filter(i => i.code === "duplicate_ref").map(i => i.message.split(";")[0])).toEqual([
    'Reference J101 is allocated in both slot "usb_compute" and slot "usb_fmu"',
    'Reference R101 is allocated in both slot "usb_compute" and slot "usb_fmu"',
    'Reference R102 is allocated in both slot "usb_compute" and slot "usb_fmu"',
  ]);
});

test("a declared port must be wired or listed as unused", () => {
  const compute = computeFmuFamily.slots.compute!;
  const { unusedPorts: _unused, ...rockchip } = compute.options.rk3566!;
  const family: FamilyDef = {
    ...computeFmuFamily,
    slots: { ...computeFmuFamily.slots, compute: { ...compute, options: { ...compute.options, rk3566: rockchip } } },
  };
  const build = buildVariant(family, "rk3566-h743");
  expect(build.ok).toBe(false);
  expect(build.issues.filter(i => i.code === "unwired_port").map(i => i.message)).toEqual([
    'Block "compute-rockchip-rk3566-som" declares port "v3v3" but no net of the block connects it; wire it or list it in unusedPorts',
  ]);
  expect(byId("rk3566-h743").issues.filter(i => i.code === "unwired_port")).toEqual([]);
});

test("a pin that changes both name and type is reported as both", () => {
  const result = comparePinmaps({ "1": { name: "VCAP", type: "power_out" } }, { "1": { name: "PA0", type: "bidirectional" } });
  expect(result.renamed).toEqual([{ pin: "1", from: "VCAP", to: "PA0" }]);
  expect(result.retyped).toEqual([{ pin: "1", name: "PA0", from: "power_out", to: "bidirectional" }]);
  expect(result.identical).toBe(false);
});

test("a slot rotation turns the block about its origin, so both USB-C receptacles open at the left edge", () => {
  for (const build of builds) {
    const placement = (ref: string) => build.netlistFile.board?.placements?.find(p => p.ref === ref);
    // The footprint's edge line is 3.675 mm from its origin: the origin sits that far inside x = 0.
    expect(placement("J101")).toEqual({ ref: "J101", position: { x: 3.675, y: 10 }, rotationDeg: 270 });
    expect(placement("J201")).toEqual({ ref: "J201", position: { x: 3.675, y: 30 }, rotationDeg: 270 });
    expect(placement("R101")).toEqual({ ref: "R101", position: { x: 9.5, y: 8 }, rotationDeg: 270 });
    expect(placement("U401")?.rotationDeg).toBeUndefined();
  }
});
