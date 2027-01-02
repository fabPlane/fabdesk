/** The same search as `aStar` + `sweepClearOk` in fab_router, on flat typed arrays. bun tight.ts <in.bin> [repetitions] */
const d = new Float64Array(await Bun.file(process.argv[2]!).arrayBuffer()); const reps = Number(process.argv[3] ?? 5);
let at = 0; const g = () => d[at++]!;
const nSlot = g(), nQ = g(), kinds = g(), cell = g(), maxPops = g(), S2 = Math.SQRT2, MOD = 4294967291;
const sSheet = new Int32Array(nSlot), sNet = new Int32Array(nSlot), sKind = new Int32Array(nSlot), sA = new Int32Array(nSlot + 1), B = new Float64Array(nSlot * 8);
const pR: number[] = [], pO: number[] = [0], xs: number[] = [], ys: number[] = [];
for (let i = 0; i < nSlot; i++) {
  sSheet[i] = g(); sNet[i] = g(); sKind[i] = g(); const n = g(); sA[i] = pR.length; const b = [1e18, 1e18, -1e18, -1e18, 1e18, -1e18, 1e18, -1e18];
  for (let j = 0; j < n; j++) { const r = g(), k = g(); pR.push(r); const e = Math.ceil(r), es = Math.ceil(r * S2);
    for (let q = 0; q < k; q++) { const x = g(), y = g(); xs.push(x); ys.push(y);
      b[0] = Math.min(b[0]!, x - e); b[1] = Math.min(b[1]!, y - e); b[2] = Math.max(b[2]!, x + e); b[3] = Math.max(b[3]!, y + e);
      b[4] = Math.min(b[4]!, x + y - es); b[5] = Math.max(b[5]!, x + y + es); b[6] = Math.min(b[6]!, x - y - es); b[7] = Math.max(b[7]!, x - y + es); }
    pO.push(xs.length); }
  B.set(b, i * 8);
}
sA[nSlot] = pR.length; const qAt = at, qLen = 14 + kinds;
const PR = new Float64Array(pR), PO = new Int32Array(pO), X = new Float64Array(xs), Y = new Float64Array(ys);
let cx0 = 1e18, cy0 = 1e18, cx1 = -1e18, cy1 = -1e18, nSheet = 0;
for (let i = 0; i < nSlot; i++) { cx0 = Math.min(cx0, Math.floor(B[i * 8]! / cell)); cy0 = Math.min(cy0, Math.floor(B[i * 8 + 1]! / cell)); cx1 = Math.max(cx1, Math.floor(B[i * 8 + 2]! / cell)); cy1 = Math.max(cy1, Math.floor(B[i * 8 + 3]! / cell)); nSheet = Math.max(nSheet, sSheet[i]! + 1); }
const W = cx1 - cx0 + 1, H = cy1 - cy0 + 1, start = new Int32Array(W * H * nSheet + 1);
const each = (i: number, f: (c: number) => void) => { for (let cy = Math.floor(B[i * 8 + 1]! / cell); cy <= Math.floor(B[i * 8 + 3]! / cell); cy++) for (let cx = Math.floor(B[i * 8]! / cell); cx <= Math.floor(B[i * 8 + 2]! / cell); cx++) f((sSheet[i]! * H + cy - cy0) * W + cx - cx0); };
for (let i = 0; i < nSlot; i++) each(i, (c) => { start[c + 1]!++; }); for (let i = 0; i < start.length - 1; i++) start[i + 1]! += start[i]!;
const fill = start.slice(), list = new Int32Array(start[start.length - 1]!); for (let i = 0; i < nSlot; i++) each(i, (c) => { list[fill[c]!++] = i; });
const stamp = new Int32Array(nSlot); let gen = 0;
const cr = (ax: number, ay: number, bx: number, by: number, px: number, py: number) => (bx - ax) * (py - ay) - (by - ay) * (px - ax);
const on = (px: number, py: number, ax: number, ay: number, bx: number, by: number) => Math.min(ax, bx) <= px && px <= Math.max(ax, bx) && Math.min(ay, by) <= py && py <= Math.max(ay, by);
const ps = (px: number, py: number, ax: number, ay: number, bx: number, by: number): number => {
  const dx = bx - ax, dy = by - ay, l = dx * dx + dy * dy, ux = px - ax, uy = py - ay, vx = px - bx, vy = py - by;
  if (l === 0 || dx * ux + dy * uy <= 0) return ux * ux + uy * uy; if (-dx * vx - dy * vy <= 0) return vx * vx + vy * vy; const c = dx * uy - dy * ux; return (c * c) / l; };
const ss = (ax: number, ay: number, bx: number, by: number, cx: number, cy: number, ex: number, ey: number): number => {
  const a = cr(ax, ay, bx, by, cx, cy), b = cr(ax, ay, bx, by, ex, ey), c = cr(cx, cy, ex, ey, ax, ay), e = cr(cx, cy, ex, ey, bx, by);
  if (((a > 0 && b < 0) || (a < 0 && b > 0)) && ((c > 0 && e < 0) || (c < 0 && e > 0))) return 0;
  if ((a === 0 && on(cx, cy, ax, ay, bx, by)) || (b === 0 && on(ex, ey, ax, ay, bx, by)) || (c === 0 && on(ax, ay, cx, cy, ex, ey)) || (e === 0 && on(bx, by, cx, cy, ex, ey))) return 0;
  return Math.min(ps(ax, ay, cx, cy, ex, ey), ps(bx, by, cx, cy, ex, ey), ps(cx, cy, ax, ay, bx, by), ps(ex, ey, ax, ay, bx, by)); };
const inPoly = (px: number, py: number, a: number, b: number): boolean => { for (let i = a; i < b; i++) { const j = i + 1 === b ? a : i + 1; if (cr(X[i]!, Y[i]!, X[j]!, Y[j]!, px, py) < 0) return false; } return true; };
const dist = (ax: number, ay: number, bx: number, by: number, p: number): number => {
  const o = PO[p]!, e = PO[p + 1]!, n = e - o, dot = ax === bx && ay === by;
  if (n === 1) return ps(X[o]!, Y[o]!, ax, ay, bx, by);
  if (n === 2) return dot ? ps(ax, ay, X[o]!, Y[o]!, X[o + 1]!, Y[o + 1]!) : ss(ax, ay, bx, by, X[o]!, Y[o]!, X[o + 1]!, Y[o + 1]!);
  if (inPoly(ax, ay, o, e) || (!dot && inPoly(bx, by, o, e))) return 0; let m = Infinity;
  for (let i = o; i < e; i++) { const j = i + 1 === e ? o : i + 1; const v = dot ? ps(ax, ay, X[i]!, Y[i]!, X[j]!, Y[j]!) : ss(ax, ay, bx, by, X[i]!, Y[i]!, X[j]!, Y[j]!); if (v < m) m = v; } return m; };
let qs = 0, net = 0, r = 0, grow = 0, q0 = 0;
function clear(ax: number, ay: number, bx: number, by: number): boolean {
  const e = Math.ceil(grow), es = Math.ceil(grow * S2);
  const x0 = Math.min(ax, bx) - e, x1 = Math.max(ax, bx) + e, y0 = Math.min(ay, by) - e, y1 = Math.max(ay, by) + e, s0 = Math.min(ax + ay, bx + by) - es, s1 = Math.max(ax + ay, bx + by) + es, d0 = Math.min(ax - ay, bx - by) - es, d1 = Math.max(ax - ay, bx - by) + es;
  gen++; const a = Math.max(Math.floor(x0 / cell), cx0), b = Math.min(Math.floor(x1 / cell), cx1), c = Math.max(Math.floor(y0 / cell), cy0), f = Math.min(Math.floor(y1 / cell), cy1);
  for (let cy = c; cy <= f; cy++) for (let cx = a; cx <= b; cx++) { const k = (qs * H + cy - cy0) * W + cx - cx0;
    for (let i = start[k]!; i < start[k + 1]!; i++) { const s = list[i]!; if (stamp[s] === gen) continue; stamp[s] = gen; if (sNet[s] === net) continue;
      const o = s * 8; if (x0 > B[o + 2]! || B[o]! > x1 || y0 > B[o + 3]! || B[o + 1]! > y1 || s0 > B[o + 5]! || B[o + 4]! > s1 || d0 > B[o + 7]! || B[o + 6]! > d1) continue;
      const req = d[q0 + 14 + sKind[s]!]!; if (req <= 0) continue;
      for (let p = sA[s]!; p < sA[s + 1]!; p++) { const need = req + r + PR[p]!; if (dist(ax, ay, bx, by, p) < need * need) return false; } } }
  return true; }
const N = 400_100, G = new Float64Array(N * 9), P = new Int32Array(N * 9), T = new Int32Array(N * 9), F = new Uint8Array(N), FT = new Int32Array(N); let run = 0;
let hf = new Float64Array(1 << 20), hh = new Float64Array(1 << 20), hq = new Int32Array(1 << 20), hs = new Int32Array(1 << 20), hn = 0;
const DX = [1, -1, 0, 0, 1, 1, -1, -1], DY = [0, 0, 1, -1, 1, -1, 1, -1];
const before = (f: number, h: number, q: number, j: number) => f < hf[j]! || (f === hf[j]! && (h < hh[j]! || (h === hh[j]! && q < hq[j]!)));
const put = (i: number, f: number, h: number, q: number, s: number) => { hf[i] = f; hh[i] = h; hq[i] = q; hs[i] = s; };
function push(f: number, h: number, q: number, s: number) { let i = hn++; while (i > 0) { const p = (i - 1) >> 1; if (!before(f, h, q, p)) break; put(i, hf[p]!, hh[p]!, hq[p]!, hs[p]!); i = p; } put(i, f, h, q, s); }
function drop() { const n = --hn; if (!n) return; const f = hf[n]!, h = hh[n]!, q = hq[n]!, s = hs[n]!; let i = 0; for (;;) { let c = 2 * i + 1; if (c >= n) break; if (c + 1 < n && before(hf[c + 1]!, hh[c + 1]!, hq[c + 1]!, c)) c++; if (before(f, h, q, c)) break; put(i, hf[c]!, hh[c]!, hq[c]!, hs[c]!); i = c; } put(i, f, h, q, s); }
function all(): string {
  let pops = 0, ok = 0, hash = 7;
  for (let n = 0; n < nQ; n++) {
    q0 = qAt + n * qLen; qs = d[q0]!; net = d[q0 + 1]!; r = d[q0 + 2]!; grow = d[q0 + 3]!; const fx = d[q0 + 4]!, fy = d[q0 + 5]!, tx = d[q0 + 6]!, ty = d[q0 + 7]!, st = d[q0 + 8]!, bend = d[q0 + 9]!, x0 = d[q0 + 10]!, y0 = d[q0 + 11]!, x1 = d[q0 + 12]!, y1 = d[q0 + 13]!;
    const w = x1 - x0 + 1, gx = Math.round((tx - fx) / st), gy = Math.round((ty - fy) / st), diag = S2 * st, D = bend > 0 ? 9 : 1; run++; hn = 0; let seq = 0, mine = 0;
    const heur = (x: number, y: number) => { const dx = Math.abs(x - gx), dy = Math.abs(y - gy), m = Math.min(dx, dy); return (m * S2 + (dx - m) + (dy - m)) * st; };
    const s = (-y0 * w - x0) * D + D - 1; G[s] = 0; P[s] = -1; T[s] = run; const h0 = heur(0, 0); push(h0 * 1.08, h0, seq++, s);
    while (hn > 0) { const f = hf[0]!, h = hh[0]!, u = hs[0]!; drop(); mine++; if (mine > maxPops) break; const c = (u / D) | 0, dir = D === 1 ? 8 : u - c * 9, x = x0 + c % w, y = y0 + ((c / w) | 0), px = fx + x * st, py = fy + y * st;
      if ((x === gx && y === gy) || (Math.max(Math.abs(x - gx), Math.abs(y - gy)) <= 8 && clear(px, py, tx, ty))) { ok++; const path: number[] = []; for (let v = u; v >= 0; v = P[v]!) path.push((v / D) | 0);
        for (let i = path.length - 1; i >= 0; i--) { const v = path[i]!; hash = (hash * 31 + fx + (x0 + v % w) * st + 67108864) % MOD; hash = (hash * 31 + fy + (y0 + ((v / w) | 0)) * st + 67108864) % MOD; } break; }
      const gc = G[u]!; if (f - h * 1.08 > gc + 1e-6) continue;
      for (let k = 0; k < 8; k++) { const nx = x + DX[k]!, ny = y + DY[k]!; if (nx < x0 || nx > x1 || ny < y0 || ny > y1) continue; const ng = gc + (k < 4 ? st : diag) + (dir !== 8 && dir !== k ? bend : 0), nc = (ny - y0) * w + nx - x0, ns = D === 1 ? nc : nc * 9 + k;
        if (T[ns] === run && G[ns]! <= ng) continue; const qx = fx + nx * st, qy = fy + ny * st;
        if (!(nx === gx && ny === gy)) { if (FT[nc] !== run) { FT[nc] = run; F[nc] = clear(qx, qy, qx, qy) ? 1 : 0; } if (!F[nc]) continue; }
        if (!clear(px, py, qx, qy)) continue; G[ns] = ng; P[ns] = u; T[ns] = run; const nh = heur(nx, ny); push(ng + nh * 1.08, nh, seq++, ns); } }
    pops += mine; }
  return `queries ${nQ} found ${ok} pops ${pops} hash ${hash}`; }
const ms: number[] = []; let line = ""; for (let i = 0; i < reps; i++) { const t = performance.now(); line = all(); ms.push(performance.now() - t); }
console.log("tight TS", line, "ms", ms.map((m) => m.toFixed(0)).join(" "), "rssMB", (process.memoryUsage().rss / 1e6) | 0);
