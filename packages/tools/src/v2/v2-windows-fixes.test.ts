import { describe, expect, test } from "bun:test";
import { ToolError, type ToolContext } from "../registry";
import { project_status } from "./inspect";
import { part_describe, parts_search } from "./parts";

function mockContext(overrides: {
  projects?: Array<{ id: string; name: string; dir: string }>;
  design?: Partial<ToolContext["services"]["design"]>;
  routers?: Array<{ id: string; state: string; ready: boolean; installState?: string }>;
}): ToolContext {
  const projects = (overrides.projects ?? []).map((p) => ({
    ...p,
    manifest: () => ({ board: {} }),
  }));
  return {
    project: null,
    accessMode: "edit",
    requireProject: () => {
      throw new ToolError("no project selected", "precondition");
    },
    services: {
      version: "0.4.0-test",
      runtimeId: "test",
      runtimeMode: "standalone",
      channel: "public",
      settings: () => ({} as never),
      projects: {
        list: async () => projects as never,
        resolve: async (ref: string) =>
          (projects.find((p) => p.id === ref || p.name === ref || p.dir === ref) ?? null) as never,
      },
      kicad: {
        resolveCli: async () => null,
      },
      design: {
        status: async () => ({
          url: "http://127.0.0.1:4020",
          ok: true,
          kicadCliExists: true,
          routers: { freerouting: { ok: true } },
        }),
        searchSymbols: async () => [],
        searchFootprints: async () => [],
        describePart: async () => {
          throw new Error("not mocked");
        },
        ...overrides.design,
      },
      routers: {
        list: () => ({
          routers: (overrides.routers ?? [
            { id: "freerouting", state: "not_installed", ready: false },
          ]) as never,
        }),
      },
    } as never,
    signal: new AbortController().signal,
  } as unknown as ToolContext;
}

describe("v1 Windows MCP regressions (#180, #181, #182)", () => {
  test("#180: project_status({ help: 'projects' }) works without a selected project", async () => {
    const ctx = mockContext({ projects: [] });
    const res = await project_status.handler({ help: "projects" }, ctx);
    expect(res.text?.length ?? 0).toBeGreaterThan(0);
  });

  test("#180: project_status({}) lists zero, one, and multiple projects without failing", async () => {
    const zero = await project_status.handler({}, mockContext({ projects: [] }));
    expect(zero.text).toContain("No local projects found");
    expect((zero.json as { projects: unknown[] }).projects).toEqual([]);

    const many = await project_status.handler(
      {},
      mockContext({
        projects: [
          { id: "p1", name: "Alpha", dir: "/tmp/alpha" },
          { id: "p2", name: "Beta", dir: "/tmp/beta" },
        ],
      }),
    );
    expect(many.text).toContain("Multiple local projects found (2)");
    expect(many.text).toContain("Alpha (p1)");
    expect(many.text).toContain("Beta (p2)");
    expect((many.json as { projects: Array<{ id: string }> }).projects.map((p) => p.id)).toEqual([
      "p1",
      "p2",
    ]);
  });

  test("#181: ready bridge router never prints contradictory 'ready (not_installed)'", async () => {
    const res = await project_status.handler({}, mockContext({ projects: [] }));
    expect(res.text).not.toContain("ready (not_installed)");
    expect(res.text).toContain("freerouting=ready (bundled)");
  });

  test("#182: parts_search and part_describe classify bridge-offline and uninitialized library errors", async () => {
    const offlineCtx = mockContext({
      design: {
        searchSymbols: async () => {
          throw new Error("FabPlane PCB bridge unreachable at http://127.0.0.1:4020: Unable to connect");
        },
        searchFootprints: async () => {
          throw new Error("FabPlane PCB bridge unreachable at http://127.0.0.1:4020: Unable to connect");
        },
        describePart: async () => {
          throw new Error("GetLibraryItem: AS_BAD_REQUEST - no enabled symbol library named 'Connector'");
        },
      },
    });
    await expect(
      parts_search.handler({ query: "USB_C_Receptacle", limit: 18 }, offlineCtx),
    ).rejects.toMatchObject({ code: "unavailable" });
    await expect(
      part_describe.handler({ libId: "Connector:USB_C_Receptacle_PowerOnly_6P" }, offlineCtx),
    ).rejects.toMatchObject({ code: "precondition" });
  });
});
