/**
 * CNC machine profiles for the CAM tools (`cam_plan`, `cam_generate`, `cam_pcb_mill`) and the desktop
 * machine picker. Shared here so the core and the renderer list the same machines.
 *
 * Every figure carries where it came from. A number we could not source is a fabPlane default and is
 * labelled as such; it is a conservative starting point, not a machine limit.
 */

export type CamMachineId = "carvera_air";

export type CamMachineProfile = {
  id: CamMachineId;
  label: string;
  /** Post-processor dialect. */
  controller: "makera";
  /** Model string the controller reports (`model = CA1, 2, …`). */
  model: string;
  /** Usable 3-axis travel in mm (X × Y × Z). */
  workAreaMm: { x: number; y: number; z: number };
  spindleRpm: { min: number; max: number };
  /** Collet that ships with the machine, mm. */
  colletMm: number;
  /** No automatic tool changer: `M6 T<n>` pauses for a manual change. */
  atc: boolean;
  /** Tool number of the wireless probe, used by auto-levelling. */
  probeTool: number;
  /** Highest cutting feed fabPlane will write, mm/min (a fabPlane cap, not a machine figure). */
  maxCutFeedMmMin: number;
  /** Clearance height above work Z0 used at tool changes, start and end, mm (fabPlane default). */
  clearanceZMm: number;
  /** Program end word. */
  programEnd: "M2";
  notes: string[];
  sources: Array<{ label: string; url: string }>;
};

export const CARVERA_AIR: CamMachineProfile = {
  id: "carvera_air",
  label: "Makera Carvera Air",
  controller: "makera",
  model: "CA1",
  workAreaMm: { x: 300, y: 200, z: 130 },
  spindleRpm: { min: 3000, max: 13000 },
  colletMm: 3.175,
  atc: false,
  probeTool: 0,
  maxCutFeedMmMin: 1500,
  clearanceZMm: 15,
  programEnd: "M2",
  notes: [
    "Millimetres only (G21). Inch mode is avoided: community firmware halts on G20.",
    "No automatic tool changer. M6 T<n> stops in the Tool state and waits for a manual change, then the machine measures the new tool on its tool setter.",
    "G28 moves to the clearance position on Carvera; it is not homing, so fabPlane does not write it.",
    "M30 does nothing on Carvera firmware; programs end with M2.",
    "Auto-levelling uses the wireless probe (T0) and Makera's M495 grid macro, or the Auto Leveling option in Makera Controller.",
  ],
  sources: [
    { label: "Makera Carvera Air product page", url: "https://www.makera.com/products/carvera-air" },
    { label: "Carvera community docs: anatomy of a Carvera (Air: 300 × 200 × 130 mm, 3000–13000 rpm)", url: "https://carvera-community.gitbook.io/docs/anatomy-of-a-carvera" },
    { label: "Makera wiki: supported codes", url: "https://wiki.makera.com/en/supported-codes" },
    { label: "Carvera community docs: M-codes", url: "https://carvera-community.gitbook.io/docs/firmware/supported-commands/mcodes" },
    { label: "Makera wiki: Carvera Air software (change tool, auto leveling)", url: "https://wiki.makera.com/en/Air/Manual/Air-software" },
  ],
};

export const CAM_MACHINES: readonly CamMachineProfile[] = [CARVERA_AIR];

export function camMachine(id: string | undefined | null): CamMachineProfile | undefined {
  return CAM_MACHINES.find((m) => m.id === id);
}
