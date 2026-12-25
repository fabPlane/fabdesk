import { ProductAnalytics } from "../src/product-analytics";
import { describe, expect, test } from "bun:test";
import { mkdtemp } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { Funnel, pick, posthogHost, posthogKey, trackBoardBuilds } from "../src/funnel";
import type { DesignService } from "@fabdesk/tools";
import { Store } from "../src/db";

async function openStore(): Promise<Store> {
  const dir = await mkdtemp(join(tmpdir(), "fabdesk-funnel-"));
  return Store.open(join(dir, "core.sqlite"));
}

describe("posthog key pick", () => {
  test("runtime wins; an explicitly empty value disables a compiled-in key", () => {
    expect(pick(["phc_runtime"], ["phc_compiled"])).toBe("phc_runtime");
    expect(pick([undefined, "phc_alias"], ["phc_compiled"])).toBe("phc_alias");
    expect(pick([""], ["phc_compiled"])).toBeUndefined();
    expect(pick([undefined], ["phc_compiled"])).toBe("phc_compiled");
    expect(pick([undefined], ["  "])).toBeUndefined();
  });

  test("POSTHOG_KEY aliases and default host", () => {
    expect(posthogKey({ POSTHOG_KEY: "phc_a" })).toBe("phc_a");
    expect(posthogKey({ POSTHOG_PROJECT_API_KEY: "phc_b" })).toBe("phc_b");
    expect(posthogKey({ FABDESK_POSTHOG_KEY: "phc_c" })).toBe("phc_c");
    expect(posthogKey({ POSTHOG_KEY: "" })).toBeUndefined();
    expect(posthogHost({})).toBe("https://us.i.posthog.com");
    expect(posthogHost({ POSTHOG_HOST: "https://eu.i.posthog.com" })).toBe(
      "https://eu.i.posthog.com",
    );
  });
});

describe("Funnel", () => {
  test("accepted activity links follow event-time owners across retries and account switches", async () => {
    const store = await openStore();
    const posts: Array<{event: string; properties: Record<string, string>}> = [];
    const funnel = new Funnel({
      store, env: { POSTHOG_KEY: "phc_test" },
      fetch: async (_, init) => {
        posts.push(JSON.parse(String(init?.body)));
        return new Response("{}");
      },
    });
    let subject = "";
    let allowed = true;
    let attempts = 0;
    const batches: Array<Array<{uuid: string}>> = [];
    const analytics = new ProductAnalytics({
      store: store.settings, version: "test", apiOrigin: "https://api.example.test",
      env: { FABDESK_TELEMETRY_ENABLED: "true" }, allowed: () => allowed,
      activityLinks: funnel, identity: () => ({ authMode: "fabplane", accountSubject: subject }),
      fetchImpl: async (input, init) => {
        const payload = await new Request(input, init).json() as {events: Array<{uuid: string}>};
        batches.push(payload.events);
        if (++attempts === 1) return new Response("{}", {status: 503});
        return Response.json({accepted: payload.events.length}, {status: 202});
      },
    });
    try {
      const anon = funnel.distinctId();
      funnel.record("onboarding_app_launched");
      analytics.track("app_open");
      subject = "first-account";
      funnel.identify(subject);
      funnel.record("onboarding_first_board_built");
      analytics.track("ai_run");
      await analytics.flush();
      await funnel.flush();
      const links = () => posts.filter(p => p.event === "fabdesk_activity_link");
      expect(links()).toHaveLength(0);
      subject = "next-account";
      funnel.identify(subject);
      analytics.track("project_created");
      funnel.resetIdentity();
      subject = "";
      const fresh = funnel.distinctId();
      analytics.track("app_open");
      await analytics.flush();
      await funnel.flush();
      expect(batches[1]?.slice(0,2)).toEqual(batches[0]!);
      expect(JSON.stringify(batches)).not.toContain("first-account");
      expect(JSON.stringify(batches)).not.toContain(anon);
      expect(links().map(p => p.properties["distinct_id"])).toEqual([anon, "first-account", "next-account", fresh]);
      expect(links().map(p => p.properties["activity_uuids"])).toEqual(batches[1]!.map(e => e.uuid));
      expect(funnel.activityOwner("stale")).toBeNull();
      analytics.track("ai_run");
      store.settings.patch({productAnalytics:false});
      await analytics.flush();
      await funnel.flush();
      expect(funnel.activityOwner()).toBeNull();
      store.settings.patch({productAnalytics:true});
      analytics.track("ai_run");
      allowed = false;
      analytics.dropPending();
      await analytics.flush();
      await funnel.flush();
      expect(links()).toHaveLength(4);
      allowed = true;
      analytics.track("ai_run");
      analytics.track("project_created");
      await analytics.flush();
      await funnel.flush();
      expect(links()).toHaveLength(5);
      expect(links().at(-1)?.properties["activity_uuids"]).toBe(batches.at(-1)!.map(e => e.uuid).join(","));
    } finally {
      analytics.dropPending();
      store.close();
    }
  });


  test("ad handoff and sign-in keep the first successful non-empty build on the same person", async () => {
    const store = await openStore();
    const bodies: Array<{ event: string; properties: Record<string, unknown> }> = [];
    const funnel = new Funnel({
      store,
      env: { POSTHOG_KEY: "phc_test" },
      fetch: async (_url, init) => {
        bodies.push(JSON.parse(String(init?.body)));
        return new Response("{}", { status: 200 });
      },
    });
    let outcome: "throw" | "failed" | "empty" | "ok" = "failed";
    const design: Pick<DesignService, "build"> = {
      async build() {
        if (outcome === "throw") throw new Error("build failed");
        return {
          ok: outcome !== "failed",
          errors: [],
          warnings: [],
          durationMs: 1,
          counts: {
            components: outcome === "ok" ? 2 : 0,
            nets: 1,
            footprintsAdded: 2,
            footprintsPlaced: 2,
          },
        };
      },
    };
    trackBoardBuilds(design, funnel);
    funnel.adoptFromProcess(
      [
        "fabplane://open?ph_id=web_ad_visitor&utm_source=openai&utm_medium=cpc&utm_campaign=india_circuits&utm_content=creative_1",
      ],
      {},
    );
    funnel.record("onboarding_app_launched");
    funnel.identify("account_subject");
    try {
      for (const next of ["failed", "empty", "throw"] as const) {
        outcome = next;
        try {
          await design.build({ projectDir: "never-sent" });
        } catch {
          /* expected throw */
        }
        expect(store.funnel.list().some((e) => e.event === "onboarding_first_board_built")).toBe(
          false,
        );
      }
      outcome = "ok";
      await design.build({ projectDir: "never-sent" });
      await design.build({ projectDir: "never-sent" });
      await funnel.flush();
      expect(bodies.find((e) => e.event === "$identify")?.properties.$anon_distinct_id).toBe(
        "web_ad_visitor",
      );
      const built = bodies.filter((e) => e.event === "onboarding_first_board_built");
      expect(built).toHaveLength(1);
      expect(built[0]?.properties).toMatchObject({
        distinct_id: "account_subject",
        utm_source: "openai",
        utm_medium: "cpc",
        utm_campaign: "india_circuits",
        utm_content: "creative_1",
      });
      const errors = bodies.filter(e => e.event === "onboarding_first_board_build_error");
      expect(errors).toHaveLength(1);
      expect(errors[0]?.properties).toMatchObject({ distinct_id: "account_subject", utm_source: "openai", failure_kind: "build_failed" });
      expect(JSON.stringify(bodies)).not.toContain("never-sent");
    } finally {
      store.close();
    }
  });

  test("first error stages use bounded categories, respect opt-out and do not send raw errors", async () => {
    const store = await openStore();
    const bodies: Array<{ event: string; properties: Record<string, unknown> }> = [];
    const funnel = new Funnel({ store, env: { POSTHOG_KEY: "phc_test" }, fetch: async (_url, init) => {
      bodies.push(JSON.parse(String(init?.body)));
      return new Response("{}", { status: 200 });
    }});
    try {
      funnel.adopt({ phId: "ad_visitor", utmCampaign: "india_circuits" });
      expect(funnel.noteError("tool", "tool_error", "mcp__fabdesk__route_run")).toBe(true);
      expect(funnel.noteError("tool", "tool_error", "/private/project/secret")).toBe(false);
      expect(funnel.noteError("ai_run", "failed")).toBe(true);
      store.settings.patch({ productAnalytics: false });
      expect(funnel.noteError("board_build", "exception")).toBe(false);
      await funnel.flush();
      expect(bodies.filter(e => e.event.startsWith("onboarding_first_"))).toHaveLength(2);
      expect(bodies.find(e => e.event === "onboarding_first_tool_error")?.properties).toMatchObject({ distinct_id: "ad_visitor", tool_group: "route", failure_kind: "tool_error", utm_campaign: "india_circuits" });
      expect(JSON.stringify(bodies)).not.toContain("/private/project/secret");
    } finally { store.close(); }
  });

  test("cancelled builds preserve their error without recording a failure", async () => {
    const store = await openStore();
    const funnel = new Funnel({ store, env: {} });
    const cancelled = new Error("private cancellation detail");
    cancelled.name = "AbortError";
    const design: Pick<DesignService, "build"> = { async build() { throw cancelled; } };
    trackBoardBuilds(design, funnel);
    try {
      await expect(design.build({ projectDir: "private" })).rejects.toBe(cancelled);
      const aborted = new AbortController();
      aborted.abort();
      const returned: Pick<DesignService, "build"> = { async build() { return { ok: false, errors: [], warnings: [], durationMs: 0, counts: { components: 0, nets: 0, footprintsAdded: 0, footprintsPlaced: 0 } }; } };
      trackBoardBuilds(returned, funnel);
      await returned.build({ projectDir: "private", signal: aborted.signal });
      expect(store.funnel.list()).toEqual([]);
    } finally { store.close(); }
  });

  test("capture is a no-op without a key and still records locally", async () => {
    const store = await openStore();
    const calls: string[] = [];
    const funnel = new Funnel({
      store,
      env: {},
      fetch: async (input) => {
        calls.push(String(input));
        return new Response("{}", { status: 200 });
      },
    });
    expect(funnel.record("onboarding_app_launched")).toBe(true);
    expect(funnel.record("onboarding_app_launched")).toBe(false);
    await funnel.flush();
    expect(calls).toEqual([]);
    expect(funnel.snapshot().events.map((e) => e.event)).toEqual(["onboarding_app_launched"]);
    store.close();
  });

  test("adopts website ph_id, aliases a minted anon id, and identifies by subject", async () => {
    const store = await openStore();
    const bodies: Array<Record<string, unknown>> = [];
    const funnel = new Funnel({
      store,
      env: { POSTHOG_KEY: "phc_test", POSTHOG_HOST: "https://example.i.posthog.com" },
      now: () => new Date("2026-11-25T00:00:00.000Z"),
      fetch: async (_input, init) => {
        bodies.push(JSON.parse(String(init?.body)) as Record<string, unknown>);
        return new Response("{}", { status: 200 });
      },
    });
    const minted = funnel.distinctId();
    expect(minted.startsWith("anon_")).toBe(true);
    funnel.adopt({
      phId: "ph_landing",
      utmSource: "google",
      utmCampaign: "try",
      gclid: "Cjw",
      referrer: "https://news.example/path",
    });
    expect(funnel.distinctId()).toBe("ph_landing");
    funnel.identify("user_subject");
    await funnel.flush();
    expect(bodies.some((b) => b.event === "$create_alias")).toBe(true);
    const alias = bodies.find((b) => b.event === "$create_alias")!;
    expect(alias.distinct_id).toBeUndefined();
    const aliasProps = alias.properties as { alias: string; distinct_id: string };
    expect(aliasProps.distinct_id).toBe(minted);
    expect(aliasProps.alias).toBe("ph_landing");
    const identify = bodies.find((b) => b.event === "$identify")!;
    expect(identify.distinct_id).toBeUndefined();
    const props = identify.properties as {
      distinct_id: string;
      $anon_distinct_id: string;
      $set_once: Record<string, string>;
    };
    expect(props.distinct_id).toBe("user_subject");
    expect(props.$anon_distinct_id).toBe("ph_landing");
    expect(props.$set_once).toEqual({
      utm_source: "google",
      utm_campaign: "try",
      gclid: "Cjw",
      referrer: "https://news.example/path",
    });
    expect(funnel.snapshot().events.some((e) => e.event === "onboarding_signed_in")).toBe(true);
    funnel.resetIdentity();
    expect(funnel.identifiedSubject()).toBeNull();
    expect(funnel.distinctId().startsWith("anon_")).toBe(true);
    expect(funnel.distinctId()).not.toBe(minted);
    expect(funnel.handoff()).toMatchObject({
      phId: "ph_landing",
      utmSource: "google",
      utmCampaign: "try",
    });
    store.close();
  });

  test("record forwards allow-listed source and drops other keys", async () => {
    const store = await openStore();
    const bodies: Array<Record<string, unknown>> = [];
    const funnel = new Funnel({
      store,
      env: { POSTHOG_KEY: "phc_test", POSTHOG_HOST: "https://example.i.posthog.com" },
      now: () => new Date("2026-11-25T00:00:00.000Z"),
      fetch: async (_input, init) => {
        bodies.push(JSON.parse(String(init?.body)) as Record<string, unknown>);
        return new Response("{}", { status: 200 });
      },
    });
    expect(
      funnel.record("onboarding_first_review_viewed", {
        source: "review",
        path: "/secret.kicad_pcb",
      }),
    ).toBe(true);
    expect(funnel.record("onboarding_first_board_viewed", { source: "schematic" })).toBe(true);
    await funnel.flush();
    const review = bodies.find((b) => b.event === "onboarding_first_review_viewed")!;
    const reviewProps = review.properties as Record<string, unknown>;
    expect(review.distinct_id).toBeUndefined();
    expect(reviewProps["distinct_id"]).toBe(funnel.distinctId());
    expect(reviewProps["source"]).toBe("review");
    expect(reviewProps["path"]).toBeUndefined();
    const board = bodies.find((b) => b.event === "onboarding_first_board_viewed")!;
    expect((board.properties as Record<string, unknown>)["source"]).toBeUndefined();
    store.close();
  });

  test("capture retries 5xx and network errors three times, not 4xx; local once stays", async () => {
    const store = await openStore();
    const statuses: number[] = [];
    const funnel5xx = new Funnel({
      store,
      env: { POSTHOG_KEY: "phc_test", POSTHOG_HOST: "https://example.i.posthog.com" },
      fetch: async () => {
        statuses.push(503);
        return new Response("no", { status: 503 });
      },
    });
    expect(funnel5xx.record("onboarding_app_launched")).toBe(true);
    await funnel5xx.flush();
    expect(statuses).toEqual([503, 503, 503]);
    expect(funnel5xx.snapshot().events.map((e) => e.event)).toEqual(["onboarding_app_launched"]);

    const four: number[] = [];
    const funnel4xx = new Funnel({
      store,
      env: { POSTHOG_KEY: "phc_test", POSTHOG_HOST: "https://example.i.posthog.com" },
      fetch: async () => {
        four.push(400);
        return new Response("no", { status: 400 });
      },
    });
    expect(funnel4xx.record("onboarding_first_project")).toBe(true);
    await funnel4xx.flush();
    expect(four).toEqual([400]);
    expect(funnel4xx.snapshot().events.map((e) => e.event)).toEqual([
      "onboarding_app_launched",
      "onboarding_first_project",
    ]);

    const net: number[] = [];
    const funnelNet = new Funnel({
      store,
      env: { POSTHOG_KEY: "phc_test", POSTHOG_HOST: "https://example.i.posthog.com" },
      fetch: async () => {
        net.push(1);
        throw new Error("ECONNRESET");
      },
    });
    expect(funnelNet.record("onboarding_first_ai_run")).toBe(true);
    await funnelNet.flush();
    expect(net).toEqual([1, 1, 1]);
    store.close();
  });

  test("later ph_id does not replace first-touch anonymous id", async () => {
    const store = await openStore();
    const bodies: Array<Record<string, unknown>> = [];
    const funnel = new Funnel({
      store,
      env: { POSTHOG_KEY: "phc_test", POSTHOG_HOST: "https://example.i.posthog.com" },
      fetch: async (_input, init) => {
        bodies.push(JSON.parse(String(init?.body)) as Record<string, unknown>);
        return new Response("{}", { status: 200 });
      },
    });
    funnel.adopt({ phId: "ph_first", utmSource: "google" });
    expect(funnel.distinctId()).toBe("ph_first");
    funnel.adopt({ phId: "ph_second", utmCampaign: "try" });
    await funnel.flush();
    expect(funnel.distinctId()).toBe("ph_first");
    expect(funnel.handoff()).toMatchObject({
      phId: "ph_first",
      utmSource: "google",
      utmCampaign: "try",
    });
    expect(bodies.some((b) => b.event === "$create_alias")).toBe(false);
    store.close();
  });

  test("opted-out alias persists the website id locally without capturing", async () => {
    const store = await openStore();
    store.settings.patch({ productAnalytics: false });
    const bodies: Array<Record<string, unknown>> = [];
    const funnel = new Funnel({
      store,
      env: { POSTHOG_KEY: "phc_test", POSTHOG_HOST: "https://example.i.posthog.com" },
      fetch: async (_input, init) => {
        bodies.push(JSON.parse(String(init?.body)) as Record<string, unknown>);
        return new Response("{}", { status: 200 });
      },
    });
    const minted = funnel.distinctId();
    expect(minted.startsWith("anon_")).toBe(true);
    funnel.adopt({ phId: "ph_landing" });
    await funnel.flush();
    expect(funnel.distinctId()).toBe("ph_landing");
    expect(bodies).toEqual([]);
    store.close();
  });

  test("productAnalytics off skips record and capture", async () => {
    const store = await openStore();
    store.settings.patch({ productAnalytics: false });
    const calls: string[] = [];
    const funnel = new Funnel({
      store,
      env: { POSTHOG_KEY: "phc_test" },
      fetch: async (input) => {
        calls.push(String(input));
        return new Response("{}", { status: 200 });
      },
    });
    expect(funnel.record("onboarding_app_launched")).toBe(false);
    funnel.identify("someone");
    await funnel.flush();
    expect(calls).toEqual([]);
    expect(funnel.snapshot().events).toEqual([]);
    store.close();
  });

  test("noteTool maps board tools without leaking paths", async () => {
    const store = await openStore();
    const funnel = new Funnel({ store, env: {} });
    funnel.noteTool("mcp__fabdesk__circuit_build");
    funnel.noteTool("route_run");
    funnel.noteTool("board_review");
    funnel.noteTool("project_import_kicad");
    expect(
      funnel
        .snapshot()
        .events.map((e) => e.event)
        .sort(),
    ).toEqual([
      "onboarding_first_kicad_import",
      "onboarding_first_project",
      "onboarding_first_review_viewed",
      "onboarding_first_route",
    ]);
    await funnel.flush();
    store.close();
  });
});

describe("agent run metrics", () => {
  test("separates concurrent calls, aggregates failures and omits private fields", async () => {
    const store = await openStore();
    const posts: Array<{ event: string; properties: Record<string, unknown> }> = [];
    const funnel = new Funnel({
      store, env: { POSTHOG_KEY: "test" },
      fetch: async (_, init) => {
        posts.push(JSON.parse(String(init?.body)));
        return new Response("{}");
      },
    });
    try {
      const shared = { threadId: "private", messageId: "private", id: "private" };
      for (const runId of ["private-a", "private-b"]) {
        funnel.observeRun({ ...shared, runId, topic: "agent.started", agentId: "claude", ts: 10 });
        funnel.observeRun({ ...shared, runId, topic: "agent.tool_use", ts: 20, input: "private",
          name: runId === "private-a" ? "mcp__private__board_route" : "private" });
      }
      const a = { ...shared, runId: "private-a" };
      funnel.observeRun({ ...a, topic: "agent.error", ts: 22, message: "invalid transport in private" });
      funnel.observeRun({ ...a, topic: "agent.tool_result", ts: 50, output: "private", isError: true });
      funnel.observeRun({ ...a, topic: "agent.tool_use", ts: 60, name: "board_route", input: "private" });
      funnel.observeRun({ ...a, topic: "agent.tool_result", ts: 65, output: "private" });
      funnel.observeRun({ ...a, topic: "agent.done", ts: 70, status: "completed" });
      funnel.observeRun({ ...shared, runId: "private-b", topic: "agent.error", ts: 75,
        message: "Codex MCP isolation: inventory command failed private" });
      funnel.observeRun({ ...shared, runId: "private-b", topic: "agent.done", ts: 80, status: "aborted" });
      await funnel.flush();
      expect(posts.map(p => p.event)).toEqual(["fabdesk_run_started", "fabdesk_run_started",
        "fabdesk_run_finished", "fabdesk_run_stage", "fabdesk_run_finished", "fabdesk_run_stage"]);
      expect(posts[2]?.properties).toMatchObject({ status: "completed", last_stage: "route", duration_ms: 60, agent: "claude", agent_error: "configuration" });
      expect(posts[3]?.properties).toMatchObject({ stage: "route", calls: 2, errors: 1, pending: 0, longest_result_ms: 30 });
      expect(posts[4]?.properties).toMatchObject({ agent_error: "mcp_isolation" });
      expect(posts[5]?.properties).toMatchObject({ stage: "other", status: "aborted", pending: 1, errors: 0 });
      expect(JSON.stringify(posts)).not.toContain("private");
    } finally { store.close(); }
  });

  test("opt-out discards queued and in-progress metrics", async () => {
    const store = await openStore();
    let count = 0;
    const funnel = new Funnel({ store, env: { POSTHOG_KEY: "test" },
      fetch: async () => { count++; return new Response("{}"); } });
    try {
      const start = { topic: "agent.started", runId: "a", threadId: "t", ts: 1, agentId: "claude" } as const;
      funnel.observeRun(start);
      store.settings.patch({ productAnalytics: false });
      funnel.clearRunMetrics();
      funnel.observeRun(start);
      store.settings.patch({ productAnalytics: true });
      funnel.observeRun({ ...start, topic: "agent.done", status: "failed" });
      await funnel.flush();
      expect(count).toBe(0);
    } finally { store.close(); }
  });
});
