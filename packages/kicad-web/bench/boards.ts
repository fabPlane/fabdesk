/**
 * Boards the benchmark opens. Nothing here is committed: the small ones are the KiCad demo
 * fixtures already in vendor/fab_pcb (read, never written), the large ones are downloaded from a
 * pinned commit into the cache and checked against the sha256 recorded here.
 */
import { join } from "node:path";
import { FAB_PCB } from "../src/paths";

export interface BoardFile {
  name: string;
  sha256: string;
  bytes: number;
  /** Download URL (pinned to a commit). Absent for files read from the vendored fixtures. */
  url?: string;
}

export interface Board {
  id: string;
  title: string;
  size: "small" | "medium" | "large";
  license: string;
  source: string;
  /** For fixtures: the directory under vendor/fab_pcb they are read from. */
  fixtureDir?: string;
  /** The `.kicad_pcb` first; a `.kicad_pro` alongside it when the project has one. */
  files: BoardFile[];
}

const FIXTURES = join(FAB_PCB, "e2e/fixtures/boards");
const raw = (repo: string, commit: string, file: string) => `https://raw.githubusercontent.com/${repo}/${commit}/${file}`;

const KINTEX = { repo: "antmicro/kintex-410t-devboard", commit: "aeacd840ec3d5b4d93b789ccd99c30c50da11d71" };
const ORIN = { repo: "antmicro/jetson-orin-baseboard", commit: "34f0e7f5fbca441191e20ed55d93cf8614e12bed" };

export const BOARDS: Board[] = [
  {
    id: "ecc83-pp",
    title: "KiCad demo ecc83-pp",
    size: "small",
    license: "CC-BY-SA-4.0 (KiCad demos)",
    source: "KiCad demos/ecc83, via vendor/fab_pcb/e2e/fixtures/boards/ecc83",
    fixtureDir: join(FIXTURES, "ecc83"),
    files: [
      { name: "ecc83-pp.kicad_pcb", sha256: "", bytes: 0 },
      { name: "ecc83-pp.kicad_pro", sha256: "", bytes: 0 },
    ],
  },
  {
    id: "pic_programmer",
    title: "KiCad demo pic_programmer",
    size: "small",
    license: "CC-BY-SA-4.0 (KiCad demos)",
    source: "KiCad demos/pic_programmer, via vendor/fab_pcb/e2e/fixtures/boards/pic_programmer",
    fixtureDir: join(FIXTURES, "pic_programmer"),
    files: [
      { name: "pic_programmer.kicad_pcb", sha256: "", bytes: 0 },
      { name: "pic_programmer.kicad_pro", sha256: "", bytes: 0 },
    ],
  },
  {
    id: "stickhub",
    title: "KiCad demo StickHub",
    size: "small",
    license: "CC BY-NC-SA 4.0 with commercial-use exemption (stickhub/LICENSE.md)",
    source: "KiCad demos/stickhub, via vendor/fab_pcb/e2e/fixtures/boards/stickhub",
    fixtureDir: join(FIXTURES, "stickhub"),
    files: [
      { name: "StickHub.kicad_pcb", sha256: "", bytes: 0 },
      { name: "StickHub.kicad_pro", sha256: "", bytes: 0 },
    ],
  },
  {
    id: "jetson-orin-baseboard",
    title: "Jetson Orin baseboard (open hardware)",
    size: "medium",
    license: "Apache-2.0",
    source: `https://github.com/${ORIN.repo} @ ${ORIN.commit}`,
    files: [
      {
        name: "jetson-orin-baseboard.kicad_pcb",
        bytes: 36103434,
        sha256: "eaeb87f5bceb46097c8161cf5e990c3609bf667f5a53668f76aa93595bd636ca",
        url: raw(ORIN.repo, ORIN.commit, "jetson-orin-baseboard.kicad_pcb"),
      },
      {
        name: "jetson-orin-baseboard.kicad_pro",
        bytes: 51588,
        sha256: "6658f8b150d948bd1b133836cc21424e49e81b04bfceef1d9e4c969606e00935",
        url: raw(ORIN.repo, ORIN.commit, "jetson-orin-baseboard.kicad_pro"),
      },
    ],
  },
  {
    id: "kintex-410t-devboard",
    title: "Kintex-7 410T devboard (open hardware), 88.5 MB",
    size: "large",
    license: "Apache-2.0",
    source: `https://github.com/${KINTEX.repo} @ ${KINTEX.commit}`,
    files: [
      {
        name: "k410t-devboard.kicad_pcb",
        bytes: 88500925,
        sha256: "2620197c8bebd6f08bdabf2cf84247c08666ff3cde0e906f5b05a1d71b9ca30f",
        url: raw(KINTEX.repo, KINTEX.commit, "k410t-devboard.kicad_pcb"),
      },
      {
        name: "k410t-devboard.kicad_pro",
        bytes: 73998,
        sha256: "3afa30d9cc24c42b19d9d7ab887afc170f5feef9dc3ee13828c910a5780ced83",
        url: raw(KINTEX.repo, KINTEX.commit, "k410t-devboard.kicad_pro"),
      },
    ],
  },
];

/** KiCanvas (MIT, https://github.com/theacodes/kicanvas), the open-source reference viewer. */
export const KICANVAS = {
  url: "https://kicanvas.org/kicanvas/kicanvas.js",
  /** What the URL served on 2026-12-27. The site has no versioned releases; a mismatch is reported, not fatal. */
  sha256: "ca910f25276c3efb9aacb3a5d6341d4d9af4736d4c875fb0440d2cc856865ab7",
  license: "MIT",
};
