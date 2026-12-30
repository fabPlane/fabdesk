import FreeCAD, Part
from FreeCAD import Vector as V
plate = Part.makeBox(40, 30, 8)
# round the four vertical outer edges (convex Z cylinders: must not become holes)
vedges = [e for e in plate.Edges if abs(e.Vertexes[0].Point.z - e.Vertexes[1].Point.z) > 7]
plate = plate.makeFillet(2.0, vedges)
h1 = Part.makeCylinder(2.0, 8, V(10, 10, 0))
h2 = Part.makeCylinder(3.0, 8, V(30, 20, 0))
# blind hole 4 mm deep from the top
h3 = Part.makeCylinder(1.5, 4, V(30, 8, 4))
# a rounded-end slot 3 mm deep: half-cylinder ends must not become holes
slot = Part.makeBox(10, 5, 3, V(8, 20, 5)).fuse(Part.makeCylinder(2.5, 3, V(8, 22.5, 5))).fuse(Part.makeCylinder(2.5, 3, V(18, 22.5, 5)))
slot = slot.removeSplitter()
part = plate.cut(h1).cut(h2).cut(h3).cut(slot)
part.exportStep("/tmp/stepgen/plate-holes.step")
print("ok", len(part.Faces))
