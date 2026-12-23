/**
 * Manufacturing reproducibility comparator for CAM exports (Gerbers, Excellon drills, BOM, CPL).
 * Retains raw SHA-256 hashes and normalizes ONLY documented volatile fields (timestamps) per format,
 * ensuring any changed drill coordinate, omitted layer, or mirrored placement fails loudly.
 */
import { createHash } from "node:crypto";
import { readFile } from "node:fs/promises";
import { extname, join } from "node:path";

export type CamArtifactFingerprint = {
  path: string;
  rawSha256: string;
  normalizedSha256: string;
  bytes: number;
};

export type CamReproducibilityReport = {
  reproducible: boolean;
  declaredArtifacts: string[];
  missingInRunA: string[];
  missingInRunB: string[];
  diffs: Array<{
    path: string;
    reason: "missing_in_a" | "missing_in_b" | "content_diff";
    rawShaA?: string;
    rawShaB?: string;
    normalizedShaA?: string;
    normalizedShaB?: string;
  }>;
  runA: Record<string, CamArtifactFingerprint>;
  runB: Record<string, CamArtifactFingerprint>;
};

const sha256 = (data: string | Uint8Array) => createHash("sha256").update(data).digest("hex");

/**
 * Strip ONLY documented timestamp metadata fields per CAM file format.
 * Never strips coordinates, aperture definitions, tool sizes, layer polarity, or placements.
 */
export function normalizeVolatileCamContent(filePath: string, content: string): string {
  const ext = extname(filePath).toLowerCase();
  const normalizedNewlines = content.replace(/\r\n/g, "\n");

  if (ext === ".gbrjob") {
    // KiCad writes a fresh timestamp in the job header. Keep version, layer list and geometry.
    const job = JSON.parse(normalizedNewlines);
    if (typeof job?.Header?.CreationDate === "string") job.Header.CreationDate = "<NORMALIZED>";
    return JSON.stringify(job);
  }

  // Gerber RS-274X / X2: only strip TF.CreationDate and KiCad "Created on ..." G04 comment timestamps
  if (/^\.(gbr|gtl|gbl|gts|gbs|gto|gbo|gtp|gbp|gm1|gko|g\d+)$/.test(ext)) {
    return normalizedNewlines
      .replace(/^%TF\.CreationDate,[^*]*\*%$/gm, "%TF.CreationDate,<NORMALIZED>*%")
      .replace(/^(G04 Created by KiCad \(PCBNEW [^*]+\) date )[\d:T +.-]+\*$/gm, "$1<NORMALIZED>*")
      .replace(/^G04 Created on [^*]*\*$/gm, "G04 Created on <NORMALIZED>*");
  }

  // Excellon drill file: only strip the header date comment line
  if (ext === ".drl") {
    return normalizedNewlines
      .replace(/^(; DRILL file .+ date )[\d:T +.-]+$/gm, "$1<NORMALIZED>")
      .replace(/^; #@! TF\.CreationDate,[\d:T +.Z-]+$/gm, "; #@! TF.CreationDate,<NORMALIZED>");
  }

  // CSV (BOM / CPL): no volatile timestamps expected; compare verbatim
  return normalizedNewlines;
}

/**
 * Compare two CAM output directories against a declared list of expected relative artifact paths.
 */
export async function compareCamExports(opts: {
  dirA: string;
  dirB: string;
  declaredArtifacts: string[];
}): Promise<CamReproducibilityReport> {
  const declaredArtifacts = [...opts.declaredArtifacts].sort();
  const runA: Record<string, CamArtifactFingerprint> = {};
  const runB: Record<string, CamArtifactFingerprint> = {};
  const missingInRunA: string[] = [];
  const missingInRunB: string[] = [];
  const diffs: CamReproducibilityReport["diffs"] = [];

  for (const rel of declaredArtifacts) {
    const bytesA = await readFile(join(opts.dirA, rel)).catch(() => null);
    const bytesB = await readFile(join(opts.dirB, rel)).catch(() => null);

    if (bytesA) {
      const textA = bytesA.toString("utf8");
      runA[rel] = {
        path: rel,
        rawSha256: sha256(bytesA),
        normalizedSha256: sha256(normalizeVolatileCamContent(rel, textA)),
        bytes: bytesA.byteLength,
      };
    } else {
      missingInRunA.push(rel);
    }

    if (bytesB) {
      const textB = bytesB.toString("utf8");
      runB[rel] = {
        path: rel,
        rawSha256: sha256(bytesB),
        normalizedSha256: sha256(normalizeVolatileCamContent(rel, textB)),
        bytes: bytesB.byteLength,
      };
    } else {
      missingInRunB.push(rel);
    }

    if (!bytesA) {
      diffs.push({ path: rel, reason: "missing_in_a" });
    } else if (!bytesB) {
      diffs.push({ path: rel, reason: "missing_in_b" });
    } else if (runA[rel]!.normalizedSha256 !== runB[rel]!.normalizedSha256) {
      diffs.push({
        path: rel,
        reason: "content_diff",
        rawShaA: runA[rel]!.rawSha256,
        rawShaB: runB[rel]!.rawSha256,
        normalizedShaA: runA[rel]!.normalizedSha256,
        normalizedShaB: runB[rel]!.normalizedSha256,
      });
    }
  }

  return {
    reproducible: diffs.length === 0,
    declaredArtifacts,
    missingInRunA,
    missingInRunB,
    diffs,
    runA,
    runB,
  };
}
