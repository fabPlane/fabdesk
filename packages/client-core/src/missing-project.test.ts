import { describe, expect, test } from "bun:test";
import { CoreHttpError } from "./CoreClient";
import { isNotFoundError, projectIsGone } from "./missing-project";

describe("isNotFoundError", () => {
  test("only a 404 from the core counts", () => {
    expect(isNotFoundError(new CoreHttpError(404, "/projects/prj_a", '{"error":"not found"}'))).toBe(true);
    expect(isNotFoundError(new CoreHttpError(503, "/projects/prj_a", '{"error":"core offline"}'))).toBe(false);
    expect(isNotFoundError(new TypeError("Failed to fetch"))).toBe(false);
    expect(isNotFoundError(null)).toBe(false);
  });
});

describe("projectIsGone", () => {
  test("a project missing from the list is gone", async () => {
    expect(await projectIsGone({ listProjects: async () => [{ id: "prj_b" }] }, "prj_a")).toBe(true);
  });

  test("a project still in the list is kept", async () => {
    expect(await projectIsGone({ listProjects: async () => [{ id: "prj_a" }] }, "prj_a")).toBe(false);
  });

  test("a failed list read rejects, so the caller keeps the project", async () => {
    const offline = { listProjects: async () => { throw new TypeError("Failed to fetch"); } };
    await expect(projectIsGone(offline, "prj_a")).rejects.toThrow("Failed to fetch");
  });
});
