import * as T from "three";
import { assemblyBody, type ModelAdjustment } from "@fabdesk/protocol";
import { nativeModelParts } from "./model-part-selection";

export type Overlap = { ref?: string | undefined; left: string; right: string; depth: number; crossing: boolean };
export type FitReport = { refs: string[]; pairs: Overlap[]; limited: boolean };
export type PreviewSettings = {
  adjustments: Map<string, ModelAdjustment>;
  refs: string[];
  inspect: boolean;
  onFit: (fit: FitReport) => void;
  studio: boolean;
};
type Objects = T.Object3D[];
function bounds(objects: Objects) {
  const box = new T.Box3();
  for (const o of objects) box.expandByObject(o, true);
  return box;
}
/** Apply a world-space delta about the combined body centre. Native glTF metres
 * map to KiCad X,Z,Y. Restore the original pose before every live edit. */
export class AssemblyPose {
  private original = new Map<T.Object3D, T.Matrix4>();
  constructor(private root: T.Object3D) {}
  apply(refs: string[], adjustments: Map<string, ModelAdjustment>) {
    for (const [o, m] of this.original) m.decompose(o.position, o.quaternion, o.scale);
    this.original.clear();
    const parts = nativeModelParts(this.root, refs);
    for (const [ref, a] of adjustments) {
      const objects = parts.get(ref);
      if (!objects?.length) continue;
      const center = bounds(objects).getCenter(new T.Vector3());
      const delta = new T.Matrix4()
        .makeTranslation(center.x + a.x / 1000, center.y + a.z / 1000, center.z + a.y / 1000)
        .multiply(new T.Matrix4().makeRotationY((a.turn * Math.PI) / 180))
        .multiply(new T.Matrix4().makeRotationX(a.flip ? Math.PI : 0))
        .multiply(new T.Matrix4().makeTranslation(-center.x, -center.y, -center.z));
      for (const o of objects) {
        this.original.set(o, o.matrix.clone());
        const local = (o.parent?.matrixWorld.clone() ?? new T.Matrix4())
          .invert()
          .multiply(delta)
          .multiply(o.matrixWorld);
        local.decompose(o.position, o.quaternion, o.scale);
      }
    }
    this.root.updateWorldMatrix(true, true);
    // Keep placement edits scoped to actual footprint nodes. Mounted hardware
    // is a separate body for fit, never an extra editable footprint.
    const allowed = new Set(refs);
    this.root.traverse(o => {
      const name = o.userData["nativeComponentName"];
      if (typeof name !== "string" || allowed.has(name)) return;
      const body = assemblyBody(name, allowed);
      if (!body || new T.Box3().setFromObject(o).isEmpty()) return;
      // Count generated replacements under their footprint while preserving
      // separate collision bodies for mounted modules and speakers.
      const key = body.accessory ? name : body.label;
      const objects = parts.get(key) ?? [];
      objects.push(o);
      parts.set(key, objects);
    });
    return parts;
  }
}

type Face = { t: T.Triangle; box: T.Box3 };
function faces(objects: Objects, region: T.Box3, budget: { left: number }) {
  const result: Face[] = [];
  for (const o of objects)
    o.traverse((mesh) => {
      if (!(mesh instanceof T.Mesh) || budget.left <= 0) return;
      const g: T.BufferGeometry = mesh.geometry,
        position = g.getAttribute("position"),
        index = g.index;
      if (!position) return;
      // Avoid spending the detailed-test budget on distant faces of a module.
      if (!g.boundingBox) g.computeBoundingBox();
      if (g.boundingBox && !g.boundingBox.clone().applyMatrix4(mesh.matrixWorld).intersectsBox(region)) return;
      const vertex = (i: number) =>
        new T.Vector3()
          .fromBufferAttribute(position, index ? index.getX(i) : i)
          .applyMatrix4(mesh.matrixWorld);
      for (let i = 0; i + 2 < (index?.count ?? position.count); i += 3) {
        if (--budget.left <= 0) return;
        const t = new T.Triangle(vertex(i), vertex(i + 1), vertex(i + 2));
        const box = new T.Box3().setFromPoints([t.a, t.b, t.c]);
        if (box.intersectsBox(region)) result.push({ t, box });
      }
    });
  return result.sort((a, b) => a.box.min.x - b.box.min.x);
}
function crosses(a: T.Triangle, b: T.Triangle) {
  const ray = new T.Ray(),
    hit = new T.Vector3();
  function segment(p: T.Vector3, q: T.Vector3) {
    const length = p.distanceTo(q);
    ray.origin.copy(p);
    ray.direction.subVectors(q, p).normalize();
    if (!ray.intersectTriangle(b.a, b.b, b.c, false, hit)) return false;
    const distance = hit.distanceTo(p);
    return distance > 1e-8 && distance < length - 1e-8;
  }
  return segment(a.a, a.b) || segment(a.b, a.c) || segment(a.c, a.a);
}
/** Bounds alone are candidates, including containment and hollow shapes.
 * Only a segment passing through a face earns the stronger surface flag. */
export function inspectFit(parts: Map<string, Objects>, refs?: readonly string[]): FitReport {
  const allowed = new Set(refs ?? parts.keys());
  const bodies = Array.from(parts, ([ref, objects]) => ({
    ref,
    body: assemblyBody(ref, allowed, objects[0]?.userData["fabplaneMate"]),
    objects,
    box: bounds(objects),
  })).sort((a, b) => a.box.min.x - b.box.min.x);
  const pairs: Overlap[] = [],
    budget = { left: 180000 };
  let comparisons = 500000,
    tests = 800000;
  sweep: for (let i = 0; i < bodies.length && pairs.length < 80; i++) {
    const a = bodies[i]!;
    for (let j = i + 1; j < bodies.length && pairs.length < 80; j++) {
      if (--comparisons <= 0) break sweep;
      const b = bodies[j]!;
      if (b.box.min.x >= a.box.max.x) break;
      // Mating pins, terminals and their own module are expected to touch.
      if (a.body?.owners.some(ref => b.body?.owners.includes(ref))) continue;
      const region = a.box.clone().intersect(b.box);
      const size = region.getSize(new T.Vector3());
      const depth = Math.min(size.x, size.y, size.z) * 1000;
      if (depth <= 0.02 + 1e-6) continue;
      let crossing = false;
      if (budget.left > 0 && tests > 0) {
        const left = faces(a.objects, region, budget),
          right = faces(b.objects, region, budget);
        scan: for (const x of left)
          for (const y of right) {
            if (--tests <= 0) break scan;
            if (y.box.min.x > x.box.max.x) break;
            if (x.box.intersectsBox(y.box) && (crosses(x.t, y.t) || crosses(y.t, x.t))) {
              crossing = true;
              break scan;
            }
          }
      }
      pairs.push({ left: a.body?.label ?? a.ref, right: b.body?.label ?? b.ref, depth, crossing,
        ...(refs ? { ref: a.body?.owners[0] ?? b.body?.owners[0] } : {}) });
    }
  }
  return {
    refs: [...parts.keys()],
    pairs,
    limited: comparisons <= 0 || budget.left <= 0 || tests <= 0 || pairs.length >= 80,
  };
}
