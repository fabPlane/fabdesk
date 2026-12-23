import { describe, expect, test } from "bun:test";
import { existsSync } from "node:fs";
import { readFile, writeFile } from "node:fs/promises";
import { join } from "node:path";
import {
  createUiToolRegistry,
  createV2Registry,
  REVIEW_CAPABLE_TOOLS,
  TOOL_NAME_RE,
  V2_CAD_TOOLS,
  V2_COMMENTS_TOOLS,
  V2_CONNECTIONS_TOOLS,
  V2_CORE_TOOL_NAMES,
  V2_SHOPPING_TOOLS,
  V2_SIM_TOOLS,
  type ToolDef,
  type ToolRegistry,
} from "@fabdesk/tools";
import { resolveMcpSessionSurface } from "../src/mcp-sessions";

const SNAPSHOT_PATH = join(import.meta.dir, "fixtures/mcp-v2-contract.snapshot.json");

/** Canonicalize any JSON-serializable value by sorting object keys recursively. */
export function canonicalizeJson(value: unknown): unknown {
  if (Array.isArray(value)) return value.map(canonicalizeJson);
  if (value && typeof value === "object") {
    const out: Record<string, unknown> = {};
    for (const key of Object.keys(value as Record<string, unknown>).sort()) {
      out[key] = canonicalizeJson((value as Record<string, unknown>)[key]);
    }
    return out;
  }
  return value;
}

function summarizeRegistry(registry: ToolRegistry) {
  return canonicalizeJson(
    registry
      .manifest()
      .map((entry) => ({
        name: entry.name,
        toolset: entry.toolset,
        annotations: entry.annotations,
        inputSchema: entry.inputSchema,
      }))
      .sort((a, b) => a.name.localeCompare(b.name)),
  );
}

function assertValidToolDefs(defs: readonly ToolDef[]) {
  const seen = new Set<string>();
  for (const def of defs) {
    expect(TOOL_NAME_RE.test(def.name)).toBe(true);
    expect(seen.has(def.name)).toBe(false);
    seen.add(def.name);
    expect(typeof def.title).toBe("string");
    expect(def.title.length).toBeGreaterThan(0);
    expect(typeof def.description).toBe("string");
    expect(def.description.length).toBeGreaterThan(0);
    // Every tool must declare explicit MCP effect hints.
    expect(typeof def.annotations.readOnlyHint).toBe("boolean");
    expect(typeof def.annotations.destructiveHint).toBe("boolean");
    expect(typeof def.annotations.openWorldHint).toBe("boolean");
  }
}

describe("MCP v2 registry baseline and drift guard (PR 1)", () => {
  test("full v2 registry (all domains + workspace + app) has no duplicate names and declares all effects", () => {
    const full = createV2Registry({
      compact: true,
      workspace: true,
      includeCad: true,
      includeSim: true,
      includeComments: true,
      includeConnections: true,
      includeShopping: true,
      includeApp: true,
    });
    assertValidToolDefs(full.list());
  });

  test("UI-only registry has no duplicate names and declares all effects", () => {
    const ui = createUiToolRegistry();
    assertValidToolDefs(ui.list());
    const defaultAgent = createV2Registry({ compact: true });
    const defaultNames = new Set(defaultAgent.list().map((t) => t.name));
    expect([...defaultNames].filter((n) => n.startsWith("app_"))).toEqual([]);
  });

  test("session surface matrix matches baseline for no-project, managed edit, review, and optional domains", async () => {
    const noProjectEdit = await resolveMcpSessionSurface({
      inProject: false,
      mode: "edit",
      env: {},
    });
    expect(noProjectEdit.registry.list().map((t) => t.name).sort()).toEqual(
      [...V2_CORE_TOOL_NAMES, "request_project_creation"].sort(),
    );

    const managedEdit = await resolveMcpSessionSurface({
      inProject: true,
      mode: "edit",
      env: {},
    });
    expect(managedEdit.registry.list().map((t) => t.name).sort()).toEqual(
      [...V2_CORE_TOOL_NAMES].sort(),
    );

    const noProjectReview = await resolveMcpSessionSurface({
      inProject: false,
      mode: "review",
      env: {},
    });
    const externalReview = await resolveMcpSessionSurface({
      inProject: true,
      mode: "review",
      env: {},
    });
    const expectedReview = [...V2_CORE_TOOL_NAMES]
      .filter((name) => REVIEW_CAPABLE_TOOLS.has(name))
      .sort();
    expect(noProjectReview.registry.list().map((t) => t.name).sort()).toEqual(expectedReview);
    expect(externalReview.registry.list().map((t) => t.name).sort()).toEqual(expectedReview);
    expect(externalReview.registry.list().map((t) => t.name)).not.toContain("request_project_creation");

    // Daemon review policy cannot be widened by an explicit ?mode=edit query param.
    const daemonLockedReview = await resolveMcpSessionSurface({
      inProject: true,
      query: new URLSearchParams({ mode: "edit" }),
      env: { FABDESK_MCP_MODE: "review" },
    });
    expect(daemonLockedReview.accessMode).toBe("review");
    expect(daemonLockedReview.registry.list().map((t) => t.name).sort()).toEqual(expectedReview);

    const domainCases = [
      { domain: "cad", expected: V2_CAD_TOOLS.map((t) => t.name) },
      { domain: "sim", expected: V2_SIM_TOOLS.map((t) => t.name) },
      { domain: "comments", expected: V2_COMMENTS_TOOLS.map((t) => t.name) },
      { domain: "connections", expected: V2_CONNECTIONS_TOOLS.map((t) => t.name) },
      { domain: "shopping", expected: V2_SHOPPING_TOOLS.map((t) => t.name) },
    ] as const;

    for (const { domain, expected } of domainCases) {
      const surface = await resolveMcpSessionSurface({
        inProject: true,
        mode: "edit",
        query: new URLSearchParams({ domains: domain }),
        env: {},
      });
      const names = surface.registry.list().map((t) => t.name);
      for (const toolName of expected) {
        expect(names).toContain(toolName);
      }
      const reviewSurface = await resolveMcpSessionSurface({
        inProject: true,
        mode: "review",
        query: new URLSearchParams({ domains: domain }),
        env: {},
      });
      for (const def of reviewSurface.registry.list()) {
        expect(REVIEW_CAPABLE_TOOLS.has(def.name)).toBe(true);
      }
    }
  });

  test("canonical contract snapshot guards against unintended tool or schema drift", async () => {
    const [noProjectEdit, managedEdit, externalReview, cad, sim, comments, connections, shopping] =
      await Promise.all([
        resolveMcpSessionSurface({ inProject: false, mode: "edit", env: {} }),
        resolveMcpSessionSurface({ inProject: true, mode: "edit", env: {} }),
        resolveMcpSessionSurface({ inProject: true, mode: "review", env: {} }),
        resolveMcpSessionSurface({ inProject: true, mode: "edit", domains: ["cad"], env: {} }),
        resolveMcpSessionSurface({ inProject: true, mode: "edit", domains: ["sim"], env: {} }),
        resolveMcpSessionSurface({ inProject: true, mode: "edit", domains: ["comments"], env: {} }),
        resolveMcpSessionSurface({ inProject: true, mode: "edit", domains: ["connections"], env: {} }),
        resolveMcpSessionSurface({ inProject: true, mode: "edit", domains: ["shopping"], env: {} }),
      ]);

    const current = canonicalizeJson({
      noProjectEdit: summarizeRegistry(noProjectEdit.registry),
      managedEdit: summarizeRegistry(managedEdit.registry),
      externalReview: summarizeRegistry(externalReview.registry),
      domains: {
        cad: summarizeRegistry(cad.registry),
        sim: summarizeRegistry(sim.registry),
        comments: summarizeRegistry(comments.registry),
        connections: summarizeRegistry(connections.registry),
        shopping: summarizeRegistry(shopping.registry),
      },
      uiOnly: summarizeRegistry(createUiToolRegistry()),
    });

    if (process.env["UPDATE_MCP_CONTRACT_SNAPSHOT"] === "1") {
      await writeFile(SNAPSHOT_PATH, JSON.stringify(current, null, 2) + "\n");
    }

    expect(existsSync(SNAPSHOT_PATH)).toBe(true);
    const saved = JSON.parse(await readFile(SNAPSHOT_PATH, "utf8"));
    expect(current).toEqual(saved);
  });
});
