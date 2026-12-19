import type { OrthographicCamera, Vector3 } from "three";

export type BoardCameraMode = { mode: "2d" | "3d"; side: "top" | "bottom"; revision?: number };
export type SavedBoardCamera = { camera: OrthographicCamera; target: Vector3; view: BoardCameraMode; span: number };

/** Keep the user's orbit, but derive camera depth from the new assembly.
 * An orthographic camera can move along its axis without changing zoom.
 * Copying the entire old camera can put its near plane inside a larger PCB. */
export function restoreBoardCamera(camera: OrthographicCamera, target: Vector3, saved: SavedBoardCamera, size: Vector3) {
  const span = Math.max(size.x, size.y, size.z);
  const direction = saved.camera.position.clone().sub(saved.target);
  const changedScale = span > saved.span * 2 || span * 2 < saved.span;
  if (changedScale) {
    // A tiny progressive preview may be replaced by the entire board.
    // Keep the new frustum and frame all corners in the previous orientation.
    target.set(0, 0, 0);
    camera.zoom = 1;
  } else {
    target.copy(saved.target);
    camera.left = saved.camera.left;
    camera.right = saved.camera.right;
    camera.top = saved.camera.top;
    camera.bottom = saved.camera.bottom;
    camera.zoom = saved.camera.zoom;
  }
  camera.up.copy(saved.camera.up);
  if (!direction.lengthSq()) direction.set(0, saved.view.side === "top" ? 1 : -1, 0);
  camera.position.copy(target).add(direction.setLength(3 * span + target.length()));
  camera.lookAt(target);
  camera.updateMatrixWorld();
  if (changedScale) camera.zoom = boardPartZoom(camera, size, .8);
  camera.updateProjectionMatrix();
}

/** Entering 3D only unlocks orbit. Keep the same projection, framing and camera pose. */
export function alignBoardCamera(camera: OrthographicCamera, target: Vector3, next: BoardCameraMode, previous: BoardCameraMode | null) {
  if (previous && previous.side === next.side && previous.revision === next.revision && (next.mode === "3d" || previous.mode === "2d")) return;
  const distance = camera.position.distanceTo(target);
  camera.up.set(0, 0, -1);
  camera.position.copy(target);
  camera.position.y += next.side === "bottom" ? -distance : distance;
}

/** Project all three box dimensions onto the camera axes, in model units. */
export function boardPartZoom(camera: OrthographicCamera, size: Vector3, fill = .46) {
  const m = camera.matrixWorld.elements;
  const extent = (axis: number) => Math.abs(m[axis]!) * size.x + Math.abs(m[axis + 1]!) * size.y + Math.abs(m[axis + 2]!) * size.z;
  const fraction = Math.max(extent(0) / (camera.right - camera.left), extent(4) / (camera.top - camera.bottom));
  // Leave room to inspect nearby pads and limit magnification of tiny geometry.
  return fraction > 0 ? Math.min(64, fill / fraction) : camera.zoom;
}
