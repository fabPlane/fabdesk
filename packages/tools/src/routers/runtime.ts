import type { RouterCatalogId, RouterList, RouterSnapshot } from "@fabdesk/protocol";
import type { DesignStatus } from "../services";

/** Installation and execution are separate. An unprobed bridge is never evidence of readiness. */
export function routerRuntime(
  id: RouterCatalogId,
  snap?: RouterSnapshot,
  bridge?: Omit<DesignStatus, "url">,
) {
  const unavailable = (state: string, reason: string) => ({ ready: false, state, reason });
  // A configured bridge may supply its own router even with no local package.
  const bridgeProvides =
    (id === "freerouting" || id === "fab_router") &&
    bridge?.ok &&
    bridge.kicadCliExists !== false &&
    bridge.routers?.[id]?.ok;
  if (snap && !snap.ready && (!bridgeProvides || snap.notice)) {
    if (snap.state === "not_installed" && snap.notice)
      return { ...unavailable("failed", snap.notice), action: "fix_or_clear_override" };
    return unavailable(
      snap.state === "not_installed" ? "missing" : snap.state,
      snap.error ?? snap.installHint ?? "Router is not installed.",
    );
  }
  if (id === "freerouting" || id === "fab_router") {
    if (!bridge) return unavailable("unknown", "PCB bridge has not been probed.");
    if (!bridge.ok)
      return unavailable("unavailable", bridge.reason ?? "The PCB backend could not be reached.");
    if (bridge.kicadCliExists === false)
      return unavailable("unavailable", "The PCB backend cannot find its KiCad runtime.");
    const engine = bridge.routers?.[id];
    if (!engine)
      return unavailable("unknown", "The PCB backend did not report this engine’s availability.");
    if (!engine.ok)
      return unavailable(
        "unavailable",
        engine.reason ?? "This engine is unavailable on the active PCB backend.",
      );
  } else if (!snap) {
    return unavailable("unknown", "Engine has not been probed.");
  }
  return { ready: true, state: "ready" };
}

export function withRouterRuntime(list: RouterList, status?: DesignStatus): RouterList {
  return {
    ...list,
    routers: list.routers.map((router) => ({
      ...router,
      runtime: routerRuntime(router.id, router, status),
    })),
  };
}

export function routerCapabilities(snapshots: RouterSnapshot[], status: DesignStatus, bridgeStartable = false) {
  const byId = new Map(snapshots.map((s) => [s.id, s]));
  const ids = new Set<RouterCatalogId>(["freerouting", "fab_router", ...byId.keys()]);
  return Object.fromEntries(
    [...ids].map((id) => {
      const snap = byId.get(id);
      // A cold standalone bridge has not checked Java or loaded its engines yet.
      const runtime = bridgeStartable && !status.ok && id === "freerouting" && snap?.ready && !snap.notice
        ? { ready: false, state: "on_demand", reason: "Installed. The bridge checks Java and the router on first use." }
        : routerRuntime(id, snap, status);
      return [
        id,
        {
          ...runtime,
          ok: runtime.ready,
          installState: snap?.state,
          ...(snap?.path ? { path: snap.path } : {}),
          ...(snap?.error ? { error: snap.error } : {}),
          ...(runtime.state === "missing" && id !== "fab_router"
            ? { setupCommand: `fabdesk-core engine install ${id}` }
            : {}),
        },
      ] as const;
    }),
  );
}
