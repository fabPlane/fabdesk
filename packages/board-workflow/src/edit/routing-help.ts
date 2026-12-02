/** Advice only: router and hand-drawn copper pass the same preservation checks. */
export function editRoutingFixes(nets: string[], workspace = "EDIT_WORKSPACE"): string {
  const route = { action: "try", workspace, actions: ["finish"] };
  const prove = {
    plan: {
      id: "hand-route",
      stack: { copper_source: "edited.kicad_pcb" },
      also_change: { nets, reason: "repair these connections by hand" },
    },
    mode: "full",
    adopt: true,
  };
  return `Fix: board_route ${JSON.stringify(route)}, or hand-route a board copy with project_read_file/project_write_file and prove copper-only changes with board_edit ${JSON.stringify(prove)}. For a part-edit candidate, use board_edit mode proof with draw {tracks:[{net,layer,points:[[x,y],[x,y]],width}],vias:[],deleteIds:[]} or connect {net,width,layers}, then adopt with board_edit {"plan":"ORIGINAL_PLAN.json","candidate":"CANDIDATE_FOLDER","mode":"proof","adopt":true}.`;
}
