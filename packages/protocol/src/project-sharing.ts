import { z } from "zod/v4";
import { AssemblyBoardInstance, AssemblyRelativePath } from "./assembly";

export const ShareId = z.string().regex(/^[A-Za-z0-9_-]{16,80}$/);
export const ProjectShareState = z.discriminatedUnion("visibility", [
  z.object({ visibility: z.literal("private") }).strict(),
  z.object({ visibility: z.literal("restricted"), projectId: z.string().uuid(), publishedAt: z.string().datetime(), revision: z.string().min(1).max(128) }).strict(),
  z
    .object({
      visibility: z.literal("unlisted"),
      shareId: ShareId,
      publishedAt: z.string().datetime(),
      revision: z.string().min(1).max(128),
    })
    .strict(),
]);
export type ProjectShareState = z.infer<typeof ProjectShareState>;

const SavedCheck = z.discriminatedUnion("state", [
  z.strictObject({
    state: z.literal("current"),
    findingCount: z.number().int().nonnegative(),
  }),
  z.strictObject({
    state: z.enum(["missing", "stale", "unavailable", "unverified"]),
  }),
]);

// Keep the legacy fallback neutral even when a reader drops the extension.
const CheckEvidence = z.strictObject({
  version: z.literal(1),
  drc: SavedCheck,
  erc: SavedCheck,
});

export const SharedBoard = z
  .object({
    id: z.string().min(1).max(80),
    name: z.string().min(1).max(120),
    sourceAvailable: z.boolean(),
    sourceState: z.enum(["pcb", "schematic-only", "missing", "unavailable"]).optional(),
    modelState: z.enum(["no-model", "unverified", "source-changed", "source-unchanged", "artifact-changed", "unavailable"]).optional(),
    checks: z
      .object({
        state: z.enum([
          "no-report",
          "unverified",
          "source-changed",
          "source-unchanged",
          "unavailable",
        ]),
        findingCount: z.number().int().nonnegative().nullable(),
        evidence: CheckEvidence.optional(),
      })
      .strict(),
    model: z
      .object({
        contentType: z.literal("model/gltf-binary"),
        dataBase64: z
          .string()
          .max(14 * 1024 * 1024)
          .refine((value) => value.length % 4 === 0 && /^[A-Za-z0-9+/]*={0,2}$/.test(value)),
      })
      .strict()
      .nullable()
      .optional(),
    preview: z
      .object({
        contentType: z.literal("image/png"),
        dataBase64: z
          .string()
          .max(8 * 1024 * 1024)
          .refine(
            (value) =>
              value.startsWith("iVBORw0KGgo") &&
              value.length % 4 === 0 &&
              /^[A-Za-z0-9+/]*={0,2}$/.test(value),
            "Expected a base64 PNG preview",
          ),
      })
      .strict()
      .nullable(),
  })
  .strict()
  .refine(({ checks, sourceAvailable, sourceState }) => {
    if (!checks.evidence) return true;
    if (checks.state !== "unverified" || checks.findingCount !== null) return false;
    const { drc, erc } = checks.evidence;
    const pcb = sourceAvailable && sourceState === "pcb";
    return (drc.state !== "current" || pcb) &&
      (erc.state !== "current" || pcb || (!sourceAvailable && sourceState === "schematic-only"));
  }, "Check evidence must match the available sources and use a neutral fallback");
export type SharedBoard = z.infer<typeof SharedBoard>;

/** Public allowlist: no local paths, source files, raw reports, notes or credentials. */
export const ProjectShareSnapshot = z
  .object({
    schema: z.literal("fabplane.project-share.v1"),
    name: z.string().min(1).max(120),
    capturedAt: z.string().datetime(),
    boards: z.array(SharedBoard).min(1).max(128),
  })
  .strict()
  .superRefine((value, ctx) => {
    if (new Set(value.boards.map((board) => board.id)).size !== value.boards.length)
      ctx.addIssue({ code: "custom", message: "Shared board IDs must be unique" });
    if (
      value.boards.reduce(
        (sum, board) =>
          sum + (board.preview?.dataBase64.length ?? 0) + (board.model?.dataBase64.length ?? 0),
        0,
      ) >
      28 * 1024 * 1024
    )
      ctx.addIssue({
        code: "custom",
        message: "Shared project previews and models exceed the size limit",
      });
  });
export type ProjectShareSnapshot = z.infer<typeof ProjectShareSnapshot>;
export const SharedProject = z
  .object({
    shareId: ShareId,
    publishedAt: z.string().datetime(),
    revision: z.string().min(1).max(128),
    snapshot: ProjectShareSnapshot,
  })
  .strict();
export type SharedProject = z.infer<typeof SharedProject>;

export function sharedProjectUrl(shareId: string, appOrigin = "https://app.fabplane.com"): string {
  return `${new URL(appOrigin).origin}/share/${ShareId.parse(shareId)}`;
}
export function openSharedProjectHref(shareId: string): string {
  return `fabplane://share/${ShareId.parse(shareId)}`;
}
/** Accept only the app's origin and exact share path; never an arbitrary URL supplied by a link. */
export function parseSharedProjectHref(raw: string): { shareId: string } | null {
  try {
    const url = new URL(raw);
    if (url.username || url.password || url.port || url.search || url.hash) return null;
    const path =
      url.protocol === "fabplane:" && url.hostname === "share"
        ? url.pathname
        : url.protocol === "https:" && url.hostname === "app.fabplane.com"
          ? url.pathname.replace(/^\/share\//, "/")
          : "";
    // HTTPS links must include /share/, rather than matching an unrelated app page.
    if (url.protocol === "https:" && !url.pathname.startsWith("/share/")) return null;
    const match = /^\/([A-Za-z0-9_-]{16,80})\/?$/.exec(path);
    return match?.[1] ? { shareId: match[1] } : null;
  } catch {
    return null;
  }
}
function savedCheckLabel(check: z.infer<typeof SavedCheck>): string {
  if (check.state !== "current") return check.state;
  const count = check.findingCount;
  return count
    ? `current at capture · ${count} listed ${count === 1 ? "finding" : "findings"}`
    : "current at capture · no listed findings in saved report";
}

export function sharedCheckLabel(checks: SharedBoard["checks"]): string {
  if (checks.evidence) {
    const { drc, erc } = checks.evidence;
    return `DRC · ${savedCheckLabel(drc)}\nERC · ${savedCheckLabel(erc)}`;
  }
  if (checks.state === "no-report") return "No saved PCB check";
  if (checks.state === "unavailable") return "Check source unavailable";
  if (checks.state === "unverified") return "Saved report · revision unverified";
  if (checks.state === "source-changed") return "PCB changed since check";
  return checks.findingCount
    ? `${checks.findingCount} PCB ${checks.findingCount === 1 ? "finding" : "findings"}`
    : "PCB-only report · no listed findings";
}

export function sharedSourceLabel(board: Pick<SharedBoard, "sourceAvailable" | "sourceState">): string {
  return board.sourceState === "schematic-only" ? "Schematic only"
    : board.sourceState === "unavailable" ? "Source unavailable"
    : board.sourceState === "pcb" || (!board.sourceState && board.sourceAvailable) ? "PCB available"
    : "PCB source missing";
}

export function sharedModelLabel(board: Pick<SharedBoard, "model" | "modelState">): string {
  if (board.modelState === "unavailable") return "Model status unavailable";
  if (board.modelState === "source-changed") return "PCB changed since export";
  if (board.modelState === "artifact-changed") return "Model changed · unverified";
  if (board.modelState === "source-unchanged") return "Saved · PCB unchanged";
  if (board.modelState === "unverified" || board.model) return "Saved · unverified";
  return "No saved model";
}

export const SharedProjectStatus = SharedProject.pick({
  shareId: true,
  publishedAt: true,
  revision: true,
});
export type SharedProjectStatus = z.infer<typeof SharedProjectStatus>;

/** Identity of an imported board and the PCB revision the link refers to. */
export const OpenLocalBoardIntent = z.object({
  localBoard: z.object({
    projectId: z.string().regex(/^prj_[a-z0-9]{1,76}$/),
    instanceId: AssemblyBoardInstance.shape.id,
    pcbSha256: z.string().regex(/^[a-f0-9]{64}$/),
  }).strict(),
}).strict();
export type OpenLocalBoardIntent = z.infer<typeof OpenLocalBoardIntent>;

export function parseLocalBoardHref(raw: string): OpenLocalBoardIntent | null {
  // Match the raw URL so normalization cannot hide dot segments or authority data.
  const match = /^fabplane:\/\/board\/([^/]+)\/([^/]+)\/([^/]+)$/.exec(raw);
  if (!match) return null;
  const [, projectId, instanceId, pcbSha256] = match;
  const parsed = OpenLocalBoardIntent.safeParse({ localBoard: { projectId, instanceId, pcbSha256 } });
  return parsed.success ? parsed.data : null;
}

export const GitHubBoardRevision = z.object({
  commit: z.string().regex(/^[a-f0-9]{40}$/),
  path: AssemblyRelativePath.refine(path => /\.(?:kicad_pcb|brd)$/i.test(path)),
}).strict();
export type GitHubBoardRevision = z.infer<typeof GitHubBoardRevision>;

export const OpenGitHubBoardIntent = z.object({
  githubBoard: GitHubBoardRevision.extend({
    repository: z.string().regex(/^[a-z0-9][a-z0-9-]{0,38}\/[a-z0-9_-][a-z0-9_.-]{0,99}$/i),
    local: OpenLocalBoardIntent.shape.localBoard.optional(),
  }).strict(),
}).strict();
export type OpenGitHubBoardIntent = z.infer<typeof OpenGitHubBoardIntent>;

export function parseGitHubBoardHref(raw: string): OpenGitHubBoardIntent | null {
  const match = /^fabplane:\/\/github-board\/([^/?#]+)\/([^/?#]+)\/([^/?#]+)\?([^#]+)$/.exec(raw);
  if (!match || raw.length > 4600) return null;
  const [, owner, repo, commit, query] = match;
  const params = new URLSearchParams(query);
  const keys = [...params.keys()];
  if (new Set(keys).size !== keys.length || keys.some(key => !["path", "project", "instance", "sha256"].includes(key))) return null;
  const hasLocal = ["project", "instance", "sha256"].some(key => params.has(key));
  const parsed = OpenGitHubBoardIntent.safeParse({ githubBoard: {
    repository: `${owner}/${repo}`, commit, path: params.get("path"),
    ...(hasLocal ? { local: { projectId: params.get("project"), instanceId: params.get("instance"), pcbSha256: params.get("sha256") } } : {}),
  } });
  return parsed.success ? parsed.data : null;
}

/** Project intents are resolved using the app's own authenticated connection. */
export const OpenSharedProjectIntent = z.union([
  z.object({ shareId: ShareId }).strict(),
  z.object({ projectId: z.string().uuid() }).strict(),
  OpenLocalBoardIntent,
  OpenGitHubBoardIntent,
]);
export type OpenSharedProjectIntent = z.infer<typeof OpenSharedProjectIntent>;
export function parseContributionProjectHref(raw:string):{projectId:string}|null {
  try {const u=new URL(raw);
    if(u.username||u.password||u.port||u.search||u.hash)return null;
    const path=u.protocol==='fabplane:'&&u.hostname==='project'?u.pathname:u.protocol==='https:'&&u.hostname==='app.fabplane.com'&&u.pathname.startsWith('/projects/')?u.pathname.slice('/projects'.length):'';
    const m=/^\/([^/]+)\/?$/.exec(path);const id=z.string().uuid().safeParse(m?.[1]);return id.success?{projectId:id.data}:null;
  }catch{return null;}
}
