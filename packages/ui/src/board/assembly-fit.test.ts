import { expect, test } from "bun:test";
import * as T from "three";
import type { StudioComponent, StudioOffer } from "@fabdesk/protocol";
import { AssemblyPose, inspectFit } from "./assembly-fit";
import { supplyLines } from "./studio-stock";
import { fitSummary, summarizeModelWarnings } from "./model-warnings";

test("world offsets use board mm under transformed parents and reset without drift", () => {
  const scene = new T.Group();
  scene.rotation.y = Math.PI / 2;
  const part = new T.Mesh(new T.BoxGeometry(0.01, 0.003, 0.005));
  part.userData["nativeComponentName"] = "U1";
  scene.add(part);
  const pose = new AssemblyPose(scene);
  const edits = new Map([["U1", { x: 3, y: 5, z: -2, turn: 90, flip: true }]]);
  for (let i = 0; i < 2; i++) {
    const parts = pose.apply(["U1"], edits);
    expect(parts.size).toBe(1);
    const center = part.getWorldPosition(new T.Vector3());
    expect(center.x).toBeCloseTo(0.003, 6);
    expect(center.y).toBeCloseTo(-0.002, 6);
    expect(center.z).toBeCloseTo(0.005, 6);
  }
  pose.apply(["U1"], new Map());
  expect(part.position.length()).toBeCloseTo(0, 6);
});
test("separate touching bodies, containment candidates and surface crossings", () => {
  const a = new T.Mesh(new T.BoxGeometry(0.01, 0.01, 0.01)),
    b = new T.Mesh(new T.BoxGeometry(0.004, 0.004, 0.004));
  const run = () =>
    inspectFit(
      new Map([
        ["J1", [a]],
        ["U1", [b]],
      ]),
    ).pairs;
  b.position.x = 0.007;
  expect(run()).toHaveLength(0);
  b.position.x = 0.005;
  expect(run()[0]?.crossing).toBe(true);
  b.position.x = 0;
  expect(run()[0]?.crossing).toBe(false);
});
test("cached placement warnings tie each offered correction to exact STEP bytes", () => {
  const digest = "a".repeat(64);
  const notes = summarizeModelWarnings([
    "D1, D2: cached EasyEDA STEP for C123. Placement needs review. https://example.com #" + digest,
    "D3: manual STEP preview. Placement needs review. https://example.com #" + digest,
  ]);
  expect(notes.candidates.get("D2")).toBe(digest);
  expect(notes.manual.get("D3")).toBe(digest);
  expect(notes.review.size).toBe(3);
});
test("tier prices use total units across references, exact codes and MPNs only", () => {
  const parts = ["R1", "R2"].map(
    (ref) =>
      ({
        ref,
        lcsc: "C123",
        mpn: "RC123",
        issues: [],
        footprint: "R_0805",
      }) as unknown as StudioComponent,
  );
  const offer: StudioOffer = {
    code: "C123",
    mpn: "RC123",
    brand: "A",
    package: "0805",
    library: "base",
    stock: 12,
    minimum: 2,
    loss: 1,
    prices: [{ from: 10, to: -1, usd: 0.04 }],
  };
  const line = (overrides: Partial<StudioOffer>) =>
    supplyLines(parts, 5, {
      at: "",
      items: [{ keyword: "C123", error: null, offers: [{ ...offer, ...overrides }] }],
    })[0]!;
  expect(line({}).total).toBeCloseTo(0.4);
  expect(line({ mpn: "other" }).status).toBe("MPN mismatch");
  expect(line({ stock: 10 }).status).toBe("Review allowance");
  expect(line({ stock: 9 }).status).toBe("Short by 1");
  expect(line({ code: "C124" }).total).toBeNull();
});

test("missing or partial geometry cannot look like a successful clearance check", () => {
  const fit = { refs: [], pairs: [], limited: false };
  expect(fitSummary(fit)).toContain("at least two");
  expect(fitSummary({ ...fit, refs: ["U1"] })).toContain("at least two");
  expect(fitSummary({ ...fit, refs: ["U1", "U2"], limited: true })).toContain("incomplete");
  expect(
    summarizeModelWarnings(["U2: no 3D model is assigned; add the exact part model."]).absent,
  ).toEqual(["U2"]);
});

test("mounted boards and terminals collide even with separate sockets", () => {
  const scene = new T.Group();
  function add(name: string, x: number, y: number) {
    const mesh = new T.Mesh(new T.BoxGeometry(.01, .01, .01));
    mesh.userData["nativeComponentName"] = name;
    mesh.position.set(x, y, 0);
    scene.add(mesh);
  }
  add("J1", 0, 0);
  add("J3", .02, 0);
  add("J1_MODULE", .004, .015);
  add("J3_MODULE", .011, .015);
  add("J3_TERMINAL", .012, .018);
  scene.children[2]!.userData["fabplaneMate"] = "J2";
  add("J2_HEADER", -.003, .015);
  add("Reference Speaker LS1", .06, 0);
  add("unrelated", .01, .015);
  const refs = ["J1", "J2", "J3"];
  const linked = new AssemblyPose(scene).apply(refs, new Map());
  const fit = inspectFit(linked, refs);
  expect(fit.refs).toContain("Reference Speaker LS1");
  expect(fit.refs).not.toContain("unrelated");
  expect(fit.pairs.map(p => [p.left,p.right,p.crossing])).toEqual([
    ["J1 module", "J3 module", true],
    ["J1 module", "J3 terminal", true],
  ]);
});

test("generated switch replacements participate in fit without double counting", () => {
  const root = new T.Group();
  for (const name of ["Approximate SW1", "Approximate SW2", "Approximate SW3"]) {
    const mesh = new T.Mesh(new T.BoxGeometry(.01, .01, .01));
    mesh.userData["nativeComponentName"] = name;
    mesh.position.x = root.children.length * .008;
    root.add(mesh);
  }
  const refs = ["SW1", "SW2"];
  const fit = inspectFit(new AssemblyPose(root).apply(refs, new Map()), refs);
  expect(fit.refs).toEqual(refs);
  expect(fit.pairs).toMatchObject([{ left: "SW1", right: "SW2", crossing: true }]);
});

test("clearance tolerance is stable at 20 microns and dense scans report limits", () => {
  const items = new Map<string, T.Object3D[]>();
  const geometry = new T.BoxGeometry(.01, .01, .01);
  for (let i = 0; i < 15; i++) items.set("U" + i, [new T.Mesh(geometry)]);
  const dense = inspectFit(items);
  expect(dense.limited).toBe(true);
  expect(dense.pairs.length).toBe(80);
  const pair = new Map([...items].slice(0, 2));
  const b = pair.get("U1")![0]!;
  for (const um of [-1, 0, 19, 20, 21]) {
    b.position.x = .01 - um / 1e6;
    expect(inspectFit(pair).pairs.length).toBe(um > 20 ? 1 : 0);
  }
});

test("a wired speaker estimate resolves its missing wire body without claiming exact CAD", () => {
  const notes = summarizeModelWarnings([
    "Could not add 3D model for LS2.",
    "Assembly model missing for Speaker (LS2). Approximate preview only.",
    "Could not add 3D model for U4.",
  ]);
  expect(notes.estimates).toEqual(["LS2"]);
  expect(notes.absent).toEqual(["U4"]);
});
