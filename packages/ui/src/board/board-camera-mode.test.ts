import { expect, test } from "bun:test";
import { OrthographicCamera, Vector3 } from "three";
import { alignBoardCamera, boardPartZoom, restoreBoardCamera } from "./board-camera-mode";

for (const side of ["top", "bottom"] as const) test(`${side} 2D to 3D preserves pan, zoom, direction and projection`, () => {
  const camera = new OrthographicCamera(-80, 80, 50, -50, .01, 1000);
  const target = new Vector3(12, 0, -7);
  camera.position.copy(target).add(new Vector3(0, side === "top" ? 120 : -120, 0));
  camera.up.set(0, 0, -1); camera.zoom = 2.5; camera.updateProjectionMatrix(); camera.lookAt(target);
  const before = camera.toJSON();
  alignBoardCamera(camera, target, { mode: "3d", side }, { mode: "2d", side });
  expect(camera.toJSON()).toEqual(before);
  expect(target.toArray()).toEqual([12, 0, -7]);
});
test("returning from an orbited 3D view flattens the selected side without losing pan or zoom", () => {
  const camera = new OrthographicCamera(-80, 80, 50, -50, .01, 1000), target = new Vector3(12, 0, -7);
  camera.position.set(42, 80, 53); camera.zoom = 3;
  const distance = camera.position.distanceTo(target);
  alignBoardCamera(camera, target, { mode: "2d", side: "bottom" }, { mode: "3d", side: "bottom" });
  expect(camera.position.toArray()).toEqual([12, -distance, -7]);
  expect(camera.zoom).toBe(3);
});
test("opening 3D directly starts above the board", () => {
  const camera = new OrthographicCamera(); camera.position.set(0, 120, 0);
  alignBoardCamera(camera, new Vector3(), { mode: "3d", side: "top" }, null);
  expect(camera.position.toArray()).toEqual([0, 120, 0]);
});

for (const mode of ["2d", "3d"] as const) test(`replacing ${mode} geometry retains the board camera, pan and zoom`, () => {
  const old = new OrthographicCamera(-80, 80, 50, -50, .01, 1000), target = new Vector3(12, 0, -7);
  old.position.set(mode === "3d" ? 42 : 12, 80, mode === "3d" ? 53 : -7);
  old.up.set(0, 0, -1); old.zoom = 2.5; old.updateProjectionMatrix(); old.lookAt(target);
  const view = { mode, side: "top" as const, revision: 2 };
  const saved = { camera: old.clone(), target: target.clone(), view, span: 80 };
  const replacement = new OrthographicCamera(-100, 100, 100, -100, .1, 2000), replacementTarget = new Vector3();
  restoreBoardCamera(replacement, replacementTarget, saved, new Vector3(80, 12, 50));
  alignBoardCamera(replacement, replacementTarget, view, saved.view);
  expect(replacement.getWorldDirection(new Vector3()).distanceTo(old.getWorldDirection(new Vector3()))).toBeLessThan(1e-10);
  expect(replacementTarget.toArray()).toEqual(target.toArray());
  expect(replacement.near).toBe(.1);
  expect(replacement.far).toBe(2000);
  const a = new Vector3(1, 4, 8).project(old);
  const b = new Vector3(1, 4, 8).project(replacement);
  expect(b.x).toBeCloseTo(a.x, 8);
  expect(b.y).toBeCloseTo(a.y, 8);
  expect(replacement.zoom).toBe(2.5);
  replacement.position.set(1, 2, 3); replacementTarget.set(0, 0, 0);
  expect(saved.camera.position.toArray()).toEqual(old.position.toArray());
  expect(saved.target.toArray()).toEqual(target.toArray());
});

for (const side of ["top", "bottom"] as const) test(`3D ${side} button resets an orbit even when that side is already selected`, () => {
  const camera = new OrthographicCamera(), target = new Vector3(4, 2, 3);
  camera.position.set(10, 20, 30); camera.zoom = 2;
  const distance = camera.position.distanceTo(target);
  alignBoardCamera(camera, target, { mode: "3d", side, revision: 2 }, { mode: "3d", side, revision: 1 });
  expect(camera.position.toArray()).toEqual([4, 2 + (side === "top" ? distance : -distance), 3]);
  expect(camera.zoom).toBe(2);
});

test("orthographic focus fits millimetre parts and accounts for height after orbit", () => {
  const camera = new OrthographicCamera(-.1, .1, .05, -.05);
  const led = new Vector3(.005, .02, .005);
  camera.position.set(0, 0, 1);
  camera.updateMatrixWorld();
  expect(boardPartZoom(camera, led)).toBeCloseTo(2.3);
  camera.rotation.x = -Math.PI / 2;
  camera.updateMatrixWorld();
  expect(boardPartZoom(camera, led)).toBeCloseTo(9.2);
  expect(boardPartZoom(camera, new Vector3())).toBe(camera.zoom);
});

test("angled overview leaves room for the projected corners of a tall assembly", () => {
  const camera = new OrthographicCamera(-100, 100, 60, -60);
  const size = new Vector3(104, 25, 63.5);
  for (const side of [1, -1]) {
    camera.up.set(0, 0, -1);
    camera.position.set(.45, side, .8).setLength(300);
    camera.lookAt(0, 0, 0);
    camera.updateMatrixWorld();
    camera.zoom = boardPartZoom(camera, size, .8);
    camera.updateProjectionMatrix();
    for (const x of [-52, 52]) for (const y of [-12.5, 12.5]) for (const z of [-31.75, 31.75]) {
      const projected = new Vector3(x, y, z).project(camera);
      expect(Math.max(Math.abs(projected.x), Math.abs(projected.y))).toBeLessThanOrEqual(.800001);
    }
  }
});

test("a 2 mm preview replaced by the 128 mm Media Deck stays inside both clipping planes", () => {
  const old = new OrthographicCamera(-.003, .003, .0012, -.0012, .000002, 2);
  old.up.set(0, 0, -1);
  old.position.set(.546149, .837487, -.018344).setLength(.006);
  old.lookAt(0, 0, 0);
  old.updateMatrixWorld();
  const size = new Vector3(.128, .018, .076);
  const camera = new OrthographicCamera(-.12, .12, .046, -.046, .000128, 128);
  const target = new Vector3();
  const corner = new Vector3(.064, .009, -.038);
  expect(corner.clone().project(old).z).toBeLessThan(-1);
  restoreBoardCamera(camera, target, {
    camera: old, target: new Vector3(), span: .002, view: { mode: "3d", side: "top" },
  }, size);
  for (const x of [-.064, .064]) for (const y of [-.009, .009]) for (const z of [-.038, .038]) {
    const point = new Vector3(x, y, z).project(camera);
    expect(Math.abs(point.z)).toBeLessThan(1);
    expect(Math.max(Math.abs(point.x), Math.abs(point.y))).toBeLessThanOrEqual(.800001);
  }
});
