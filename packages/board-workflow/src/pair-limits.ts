/** Pair guidance is advisory unless a field was supplied by the owner. */
import type { NetClassSpec, PairGuidance, Requirements } from "./requirements";

export interface PairLimits {
  skew_max_mm?: number;
  coupled_share_min?: number;
  coupling_applies_from_mm?: number;
}
const DEFAULT_BASIS = "Fabdesk default for pairs without an owner limit";
// Published length guidance, not protocol compliance limits. 1 mil = 0.0254 mm;
// no time-to-distance conversion or stack/propagation assumption is needed here.
const INTERFACES = [
  // TI SLLA414A, High-Speed Layout Guidelines for Signal Conditioners and USB Hubs,
  // §2.2: recommends 5 mil intra-pair matching for SuperSpeed.
  // https://www.ti.com/lit/an/slla414a/slla414a.pdf
  {
    name: "USB SuperSpeed",
    matches: (name: string) => {
      const tokens = name.split(/[/.]/);
      const leaf = tokens.at(-1)!;
      // A sheet token is context only when the leaf is a bare lane. A named
      // interface such as SATA_TX_P never inherits USB from its sheet.
      const usbLane = /^(?:USB(?:C[0-9]*|3[0-9]*|[0-9]*[_-]?SS)(?:[_-][0-9]+)?[_-]?)(?:SS)?(?:TX|RX)[0-9]*[_-]?[PN]$/;
      const bareLane = /^(?:SS)?(?:TX|RX)[0-9]*[_-]?[PN]$/.test(leaf);
      return usbLane.test(leaf) || /^SS[_-]?(?:TX|RX)[0-9]*[_-]?[PN]$/.test(leaf) || (bareLane && tokens.slice(0, -1).some(t =>
        /(?:^|[^A-Za-z0-9])(?:USB3[0-9]*|SS)(?:$|[^A-Za-z0-9])/.test(t)));
    },
    mm: 0.127,
    source: "TI SLLA414A §2.2 (5 mil)",
  },
  // TI SPRAAR7J, High-Speed Interface Layout Guidelines, Appendix A, Table A-1:
  // AM335x/AM437x/AMIC1xx USB2 intra-pair skew <= 50 mil. Used as advisory
  // layout guidance only: the net name does not identify the actual transceiver.
  // https://www.ti.com/lit/an/spraar7j/spraar7j.pdf
  {
    name: "USB 2.0",
    matches: (name: string) => {
      const tokens = name.split(/[/.]/);
      // KiCad generated names wrap the signal in Net-(reference-signal).
      const leaf = tokens.at(-1)!.replace(/^Net-\([^()-]+-/, "").replace(/\)$/, "");
      const usbContext = tokens.some(t => /(?:^|[^A-Za-z0-9])USB(?:C[0-9]*|[0-9]*(?:DN)?)(?=$|[^A-Za-z0-9]|D[PNM])/.test(t));
      return usbContext && /(?:^|[^A-Za-z0-9]|USB(?:C[0-9]*|[0-9]*))D(?:[_-]?[PNM][0-9]*|[+-])$/.test(leaf);
    },
    mm: 1.27,
    source: "TI SPRAAR7J Table A-1 (50 mil)",
  },
] as const;

export function resolvePairLimits(p: string, n: string, rule?: NetClassSpec, guidance?: PairGuidance) {
  const guide = INTERFACES.find((row) => row.matches(p) && row.matches(n));

  const skewBasis = guide ? `${guide.name}: ${guide.source}` : DEFAULT_BASIS;
  const basis = {
    skew: rule?.intra_pair_skew_max_mm !== undefined ? "owner requirements" : (guidance?.limits.skew_max_mm !== undefined ? guidance.fieldBasis.skew : skewBasis),
    coupling: rule?.min_coupled_share !== undefined ? "owner requirements" : (guidance?.limits.coupled_share_min !== undefined ? guidance.fieldBasis.coupling : DEFAULT_BASIS),
    from: rule?.coupling_applies_from_mm !== undefined ? "owner requirements" : (guidance?.limits.coupling_applies_from_mm !== undefined ? guidance.fieldBasis.from : DEFAULT_BASIS),
  };
  return {
    limits: {
      skew_max_mm: rule?.intra_pair_skew_max_mm ?? guidance?.limits.skew_max_mm ?? guide?.mm ?? 2.5,
      coupled_share_min: rule?.min_coupled_share ?? guidance?.limits.coupled_share_min ?? 0.5,
      coupling_applies_from_mm: rule?.coupling_applies_from_mm ?? guidance?.limits.coupling_applies_from_mm ?? 7,
    },
    basis: `skew: ${basis.skew}; coupled share: ${basis.coupling}; coupling length: ${basis.from}`,
    fieldBasis: basis,
    owner: {
      skew: rule?.intra_pair_skew_max_mm !== undefined,
      coupling: rule?.min_coupled_share !== undefined,
    },
  };
}

/** Advisory lookup never adds pair identity or geometry. */
export function recordedPairGuidance(req: Requirements | undefined, p: string, n: string): PairGuidance | undefined {
  return req?.acceptance.pair_guidance?.[JSON.stringify([p,n])] ?? req?.acceptance.pair_guidance?.[JSON.stringify([n,p])];
}
