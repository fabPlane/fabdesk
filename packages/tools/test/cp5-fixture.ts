export const id = "11111111-1111-4111-8111-111111111111";
export const clean =
  '(segment (start 3 8) (end 7 8) (width 0.2) (layer "F.Cu") (net 2) (uuid "22222222-2222-4222-8222-222222222222"))';
export const via =
  '(via (at 7 8) (size 0.8) (drill 0.4) (layers "F.Cu" "B.Cu") (net 2) (uuid "33333333-3333-4333-8333-333333333333"))';
export const board = `(kicad_pcb (version 20241229) (generator "pcbnew")
 (net 0 "") (net 1 "A") (net 2 "B")
 (gr_rect (start 0 0) (end 10 10) (stroke (width 0.1) (type default)) (layer "Edge.Cuts"))
 (footprint "Test:Pad" (layer "F.Cu") (at 5 5 90) (property "Reference" "R1" (at 0 0) (layer "F.SilkS"))
   (fp_rect (start -1 -2) (end 1 2) (stroke (width 0.1) (type default)) (layer "F.CrtYd"))
   (pad "1" smd rect (at 0 0 90) (size 1 2) (layers "F.Cu") (net 2 "B")))
 (footprint "Test:Anchor" (layer "F.Cu") (at 1 5) (property "Reference" "J1" (at 0 0) (layer "F.SilkS"))
   (pad "1" smd rect (at 0 0) (size 1 1) (layers "F.Cu") (net 1 "A")))
 (footprint "Test:Anchor" (layer "F.Cu") (at 9 5) (property "Reference" "J2" (at 0 0) (layer "F.SilkS"))
   (pad "1" smd rect (at 0 0) (size 1 1) (layers "F.Cu") (net 1 "A")))
 (segment (start 1 5) (end 9 5) (width 0.2) (layer "F.Cu") (net 1) (uuid "${id}"))
 ${clean}
 ${via})`;
