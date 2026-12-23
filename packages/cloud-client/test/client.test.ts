import { expect, test } from "bun:test";
import { FabplaneClient } from "../src";

test("cloud requests scope authorization and preserve query, image and response semantics", async () => {
  const requests: Request[] = [];
  const api = new FabplaneClient({
    token: "test",
    fetch: async (url, init) => {
      requests.push(new Request(url, init));
      return init?.method === "DELETE"
        ? new Response(null, { status: 204 })
        : Response.json({ items: [], nextCursor: "next" });
    },
  });
  expect((await api.listInventory("a/b", { cursor: "a+b" })).nextCursor).toBe("next");
  expect(requests[0]?.url).toContain("/orgs/a%2Fb/inventory?cursor=a%2Bb");
  expect(requests[0]?.headers.get("authorization")).toBe("Bearer test");
  await api.uploadInventoryImage("org", "item", {
    data: new Uint8Array([1]),
    contentType: "image/png",
    filename: "part.png",
  });
  expect((await requests[1]!.formData()).get("image")).toBeInstanceOf(Blob);
  expect(await api.deleteCartItem("a", "b", "c")).toBeUndefined();
  await api.getSharedProject("share");
  await api.postTelemetryEvents([]);
  for (const req of requests.slice(3)) expect(req.headers.has("authorization")).toBe(false);
});
test("a rejected inventory adjustment is surfaced once", async () => {
  let count = 0;
  const api = new FabplaneClient({
    fetch: async () => {
      count++;
      return Response.json({ error: "conflict" }, { status: 409 });
    },
  });
  await expect(api.adjustInventory("org", "item", -1)).rejects.toMatchObject({
    status: 409,
    code: "conflict",
  });
  expect(count).toBe(1);
});

test("sharing and contributions keep visibility, revision and source endpoints distinct", async () => {
  const calls: Request[] = [];
  const api = new FabplaneClient({
    origin: "example.test/",
    fetch: async (url, init) => {
      calls.push(new Request(url, init));
      return Response.json({});
    },
  });
  await api.publishProjectShare("a", {}, "restricted");
  await api.publishProjectShare("a", {}, "unlisted");
  await api.publishProjectShare("a", {}, undefined, { updateOnly: true });
  expect(() => api.publishProjectShare("a", {}, "restricted", { updateOnly: true })).toThrow(
    TypeError,
  );
  await api.listSharedProjects();
  await api.listContributionBoards("p");
  await api.downloadBoardSource("p", "b/c");
  await api.publishBoardRevision("p", "b", { baseRevision: 2 });
  expect(
    calls.map((r) => r.method + " " + r.url.replace("https://example.test/v1/private/", "")),
  ).toEqual([
    "PUT project-shares/a/restricted",
    "PUT project-shares/a?visibility=unlisted",
    "PUT project-shares/a/snapshot",
    "GET shared-projects",
    "GET shared-projects/p/boards",
    "GET shared-projects/p/boards/b%2Fc/source",
    "PUT shared-projects/p/boards/b/revisions",
  ]);
  expect(await calls[6]!.json()).toEqual({ baseRevision: 2 });
});

test("cart synchronization preserves source and inventory accepts JSON and files", async () => {
  const calls: Request[] = [];
  const api = new FabplaneClient({
    fetch: async (url, init) => {
      calls.push(new Request(url, init));
      return Response.json({});
    },
  });
  await api.listCarts("o", { projectId: "a b" });
  await api.replaceCartItems("o", "c", [], "bom");
  await api.createInventoryItem("o", { name: "R" });
  await api.createInventoryItem("o", { name: "R" }, [
    { data: new Uint8Array([1]), contentType: "image/png" },
  ]);
  expect(calls[0]!.url).toEndWith("/orgs/o/carts?projectId=a+b");
  expect(calls[1]!.method).toBe("PUT");
  expect(await calls[1]!.json()).toEqual({ items: [], source: "bom" });
  expect(await calls[2]!.json()).toEqual({ name: "R" });
  const form = await calls[3]!.formData();
  expect(form.get("item")).toBe(JSON.stringify({ name: "R" }));
  expect(form.get("image")).toBeInstanceOf(Blob);
});

test("API errors preserve server detail or plain text", async () => {
  for (const body of [
    '{"error":"denied","message":"permission denied"}',
    '{"error_description":"permission denied"}',
    "permission denied",
  ]) {
    const api = new FabplaneClient({ fetch: async () => new Response(body, { status: 403 }) });
    await expect(api.listOrgs()).rejects.toThrow(/permission denied/);
  }
});
