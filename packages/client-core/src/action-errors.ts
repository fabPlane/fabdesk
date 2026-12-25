// Only fixed labels can leave this module. Paths, response text and IDs stay local.
const actions: [RegExp, string][] = [
  [/^\/v1\/auth\/login$/, "sign_in"],
  [/^\/projects$/, "project_create"],
  [/^\/projects\/import-folder$/, "folder_import"],
  [/^\/projects\/(import-github|github-board\/resolve)$/, "github_import"],
  [/^\/projects\/[^/]+\/adopt-board$/, "board_import"],
  [/^\/projects\/[^/]+\/promote$/, "draft_promote"],
  [/^\/projects\/[^/]+\/share$/, "project_share"],
  [/^\/projects\/[^/]+\/order$/, "order"],
  [/^\/projects\/[^/]+\/fab-quotes$/, "quote"],
  [/^\/projects\/[^/]+\/shopping-list(\/.*)?$/, "shopping_list"],
  [/^\/projects\/[^/]+\/comments(\/.*)?$/, "comments"],
  [/^\/threads$/, "chat_create"],
  [/^\/threads\/[^/]+\/messages$/, "chat_send"],
  [/^\/settings(\/.*)?$/, "settings_save"],
  [/^\/routers\/[^/]+\/install$/, "router_install"],
  [/^\/v1\/speech\/transcribe$/, "speech_transcribe"],
  [/^\/tools\/circuit_build$/, "build"],
  [/^\/tools\/(board_route|route_run)$/, "route"],
  [/^\/tools\/(verify_drc|kicad_drc)$/, "drc"],
  [/^\/tools\/(verify_erc|kicad_erc)$/, "erc"],
  [/^\/tools\/pcb_place$/, "placement"],
  [/^\/tools\/pcb_(define|resize)_outline$/, "outline"],
  [/^\/tools\/render_glb$/, "render_3d"],
  [/^\/tools\/render_/, "render"],
  [/^\/tools\/export_gerbers$/, "export_gerbers"],
  [/^\/tools\/export_bom$/, "export_bom"],
  [/^\/tools\/export_/, "export"],
  [/^\/tools\/cad_/, "cad"],
];

const knownCodes = new Set([
  "invalid_args", "invalid_parent_directory", "project_not_found", "thread_not_found",
  "parent_thread_not_found", "cloud_signed_out", "approval_not_supported", "internal",
  "not_found", "unauthorized", "forbidden", "conflict", "timeout", "unavailable",
]);

export type ActionFailure = { action: string; reason: string; repeat: boolean };

type ToolResult = { ok?: unknown; isError?: unknown };

function toolFailed(result: ToolResult | null | undefined): boolean {
  return result?.ok === false || result?.isError === true;
}

export function actionErrors(send: (failure: ActionFailure) => void, now = Date.now) {
  const recent = new Map<string, { first: number; repeated: boolean }>();
  const jobs = new Map<string, string>();
  return (path: string, method: string, result: unknown, failure?: number | "network" | "timeout" | "decode", code?: string) => {
    const route = path.split("?")[0]!;
    const job = route.startsWith("/jobs/");
    const action = job ? jobs.get(route) : method === "GET" || method === "HEAD" ? undefined
      : actions.find(([pattern]) => pattern.test(route))?.[1];
    if (!action) return;
    const data = result as (ToolResult & { jobId?: unknown; status?: unknown; result?: ToolResult }) | null;
    let reason: string;
    if (failure !== undefined) {
      if (code === "cancelled") return;
      reason = typeof failure === "number" ? `http_${failure}` : failure;
      if (code && knownCodes.has(code)) reason += "_" + code;
    } else if (job) {
      if (data?.status !== "failed" && data?.status !== "done" && data?.status !== "cancelled") return;
      jobs.delete(route);
      if (data.status === "cancelled") return;
      if (data.status !== "failed" && !toolFailed(data.result)) return;
      reason = "job_failed";
    } else if (route.startsWith("/tools/") && typeof data?.jobId === "string") {
      if (jobs.size >= 128) jobs.delete(jobs.keys().next().value!);
      jobs.set("/jobs/" + encodeURIComponent(data.jobId), action);
      return;
    } else if (route.startsWith("/tools/") && (toolFailed(data) || toolFailed(data?.result))) {
      reason = "tool_failed";
    } else return;

    // Report the first occurrence and one repeat per minute, even during polling storms.
    const key = action + "/" + reason;
    const time = now();
    const prior = recent.get(key);
    const repeat = !!prior && time - prior.first < 60_000;
    if (repeat && prior.repeated) return;
    recent.set(key, { first: repeat ? prior.first : time, repeated: repeat });
    send({ action, reason, repeat });
  };
}
