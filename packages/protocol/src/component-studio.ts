export type ModelAdjustment = {
  x: number;
  y: number;
  z: number;
  turn: number;
  flip: boolean;
  candidate?: string | undefined;
};
export type StudioComponent = {
  ref: string;
  value: string;
  footprint: string;
  side: string;
  pins: number;
  nets: string[];
  key: string;
  mpn: string;
  lcsc: string;
  manufacturer: string;
  datasheet: string;
  sources: string[];
  issues: string[];
  saved: boolean;
  adjustment: ModelAdjustment | null;
  suggestion: { mpn: string; lcsc: string; file: string } | null;
};
export type StudioReport = {
  revision: string;
  parts: StudioComponent[];
  notices: string[];
  excluded: number;
};
export type StudioChecks = {
  drc: { errors: number; warnings: number; unconnected: number; parity: number | null } | null;
  erc: { errors: number; warnings: number } | null;
  notes: string[];
};
export type StudioOffer = {
  code: string;
  mpn: string;
  brand: string;
  package: string;
  library: string;
  stock: number | null;
  minimum: number | null;
  loss: number | null;
  prices: { from: number; to: number; usd: number }[];
};
export type StudioStock = {
  at: string;
  items: { keyword: string; error: string | null; offers: StudioOffer[] }[];
};
