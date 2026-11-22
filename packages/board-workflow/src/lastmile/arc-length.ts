/** Length of a copper arc through start, mid and end (the circle through the three points; a straight line if collinear). */
export function arcLength(a: [number, number], m: [number, number], b: [number, number]): number {
  const d = 2 * (a[0] * (m[1] - b[1]) + m[0] * (b[1] - a[1]) + b[0] * (a[1] - m[1]));
  if (Math.abs(d) < 1e-12) return Math.hypot(b[0] - a[0], b[1] - a[1]);
  const sq = (p: [number, number]) => p[0] * p[0] + p[1] * p[1];
  const cx = (sq(a) * (m[1] - b[1]) + sq(m) * (b[1] - a[1]) + sq(b) * (a[1] - m[1])) / d;
  const cy = (sq(a) * (b[0] - m[0]) + sq(m) * (a[0] - b[0]) + sq(b) * (m[0] - a[0])) / d;
  const r = Math.hypot(a[0] - cx, a[1] - cy);
  const ang = (p: [number, number]) => Math.atan2(p[1] - cy, p[0] - cx);
  const tau = 2 * Math.PI, norm = (x: number) => ((x % tau) + tau) % tau;
  const toEnd = norm(ang(b) - ang(a)), toMid = norm(ang(m) - ang(a));
  return r * (toMid <= toEnd ? toEnd : tau - toEnd);
}
