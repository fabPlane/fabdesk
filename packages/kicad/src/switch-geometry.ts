import { box, disk, type Shape } from "./assembly-geometry";

// Display-only approximations in KiCad footprint coordinates, in mm.
// Origin is pin 1 on MX and the footprint origin on the two SMT parts.
const nylon = "#20232b",
  lip = "#3b404b",
  recess = "#101218";
const steel = "#abb4c0",
  contact = "#e6ae45",
  copper = "#cd9250";

function mx(): Shape[] {
  const x = -2.54,
    y = 5.08;
  const parts = [
    box("MX base", nylon, x, y, 0, 13.8, 13.8, 4.5, 0.5),
    box("Plate flange", lip, x, y, 4.5, 15.5, 15.5, 0.75, 0.5),
    box("Lower cover", nylon, x, y, 5.25, 14, 14, 0.8, 0.45),
    box("Upper cover", lip, x, y, 6.05, 12.9, 12.3, 1.2, 0.5),
    box("Housing", nylon, x, y, 7.25, 11.7, 10.6, 1.9, 0.42),
    box("Guide", recess, x, y, 9.15, 7.3, 6.1, 0.12, 0.6),
    box("Slider", "#ac2332", x, y, 9.27, 5.5, 4.3, 1.05, 0.43),
    box("Stem", "#ed3841", x, y, 10.32, 4.1, 1.22, 4.15, 0.11),
    box("Stem", "#ed3841", x, y, 10.32, 1.22, 4.1, 4.15, 0.11),
    disk("Locator", nylon, x, y, -3.2, 3.8, 3.2),
    box("Lead", copper, 0, 0, -3.4, 0.84, 0.42, 3.4),
    box("Lead", copper, -6.35, 2.54, -3.4, 0.84, 0.42, 3.4),
    box("LED recess", recess, x, y + 4.15, 9.15, 4.5, 1.65, 0.11, 0.32),
  ];
  for (const sign of [-1, 1]) {
    parts.push(box("Plate clip", lip, x, y + sign * 7, 2.6, 5, 0.85, 1.65, 0.23));
    for (const end of [-1, 1]) {
      parts.push(box("Latch", lip, x + sign * 6.88, y + end * 3.65, 3.3, 0.9, 2.1, 3.3, 0.14));
      parts.push(
        box("Slide rail", lip, x + sign * 4.95, y + end * 2.18, 9.15, 0.92, 3.3, 0.26, 0.21),
      );
    }
  }
  return parts;
}

function tactile(): Shape[] {
  const parts = [
    box("Tactile base", nylon, 0, 0, 0, 5.1, 5.1, 1.72, 0.35),
    box("Cover", steel, 0, 0, 1.72, 4.94, 4.94, 0.24, 0.4),
    disk("Retainer", recess, 0, 0, 1.96, 3.45, 0.17),
    disk("Button", nylon, 0, 0, 2.13, 2.9, 1.15),
  ];
  for (const sx of [-1, 1])
    for (const sy of [-1, 1]) {
      parts.push(disk("Rivet", nylon, sx * 1.87, sy * 1.87, 1.96, 0.65, 0.19));
      parts.push(box("Lead", steel, sx * 2.86, sy * 1.875, 0, 1.38, 0.79, 0.23));
    }
  return parts;
}

function usbC(): Shape[] {
  const parts = [
    box("USB-C shell", steel, 0, 0, 3.04, 7.45, 7.4, 0.22, 0.18),
    box("Shield", steel, 0, 0, 0, 7.45, 7.4, 0.22, 0.18),
    box("Insulator", nylon, 0, -2.38, 0.22, 7.65, 2.1, 2.82, 0.24),
    box("Tongue", nylon, 0, 0.22, 1.3, 6.68, 4.95, 0.64, 0.38),
  ];
  for (const s of [-1, 1]) {
    parts.push(box("Side wall", steel, s * 4.23, 0, 0.57, 0.22, 7.4, 2.12));
    for (const z of [0.22, 2.65])
      parts.push(box("Fold", steel, s * 3.89, 0, z, 0.73, 7.4, 0.39, 0.17));
    for (const y of [-3.13, 1.05])
      parts.push(box("Shield tab", steel, s * 4.32, y, -1.42, 0.27, 0.95, 2));
    parts.push(box("Spring", nylon, s * 1.83, 0.3, 3.26, 0.6, 2.22, 0.02, 0.17));
    for (const x of [0.25, 0.75, 1.25, 1.75, 2.45, 3.25]) {
      parts.push(box("SMD lead", steel, s * x, -3.88, 0, 0.24, 1.18, 0.17));
      for (const z of [1.26, 1.94])
        parts.push(box("Contact", contact, s * x * 0.92, 1.24, z, 0.22, 2.35, 0.04));
    }
  }
  return parts;
}

export const switchModels = new Map([
  ["Button_Switch_Keyboard:SW_Cherry_MX_1.00u_PCB", mx],
  ["Button_Switch_SMD:SW_Push_1P1T_XKB_TS-1187A", tactile],
  ["Connector_USB:USB_C_Receptacle_HRO_TYPE-C-31-M-12", usbC],
]);
