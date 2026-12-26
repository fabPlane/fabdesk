import { useEffect, useState } from "react";
import { useQueryClient } from "@tanstack/react-query";
import { FabPlaneLogo } from "../components/FabPlaneLogo";
import { Button, Input, Spinner } from "../components/ui";
import { UpdateNotice } from "../components/UpdateNotice";
import { acceptAuthSnapshot, deviceLoginUrl, useCore } from "@fabdesk/client-core";
import { useAuthStore } from "@fabdesk/client-core";
import { isMac } from "../util";
import { isRevealDevOptionsShortcut, showDevSignInOptions } from "./dev-options";

const STAGING_PASSWORD_HINT =
  "Staging/local only. Password login is not available in production.";

/**
 * Browser device-code sign-in, or local use without an account wherever the host can switch the core
 * to local mode (the desktop app, packaged or not). Only the staging password form is a dev option:
 * shown up front in dev builds, behind the undocumented Cmd+L / Ctrl+L reveal in every other build
 * (see `showDevSignInOptions`).
 */
export function LoginScreen() {
  const { client, host } = useCore();
  const cache = useQueryClient();
  const state = useAuthStore((s) => s.state);
  const [revealed, setRevealed] = useState(false);
  const devOptions = showDevSignInOptions({ devBuild: host.devBuild, revealed });
  const [busy, setBusy] = useState(false);
  const [error, setError] = useState<string | null>(null);
  const [email, setEmail] = useState("");
  const [password, setPassword] = useState("");

  // Poll while pending in case the SSE stream is not up yet.
  useEffect(() => {
    if (state?.status !== "pending") return;
    let active = true;
    const id = setInterval(() => {
      const before = useAuthStore.getState().state;
      client
        .authState()
        .then((next) => { if (active) acceptAuthSnapshot(cache, before, next); })
        .catch(() => {});
    }, 2500);
    return () => { active = false; clearInterval(id); };
  }, [state?.status, client, cache]);

  useEffect(() => {
    if (host.devBuild) return;
    const onKey = (e: KeyboardEvent) => {
      if (!isRevealDevOptionsShortcut(e, host.platform)) return;
      e.preventDefault();
      setRevealed((v) => !v);
    };
    window.addEventListener("keydown", onKey);
    return () => window.removeEventListener("keydown", onKey);
  }, [host.devBuild, host.platform]);

  const loginWithPassword = async () => {
    setBusy(true);
    setError(null);
    try {
      const before = useAuthStore.getState().state;
      const next = await client.login({ email: email.trim(), password });
      if (acceptAuthSnapshot(cache, before, next) && next.status === "error" && next.error)
        setError(next.error);
    } catch (e) {
      setError(e instanceof Error ? e.message : String(e));
    } finally {
      setBusy(false);
    }
  };

  const loginWithDevice = async () => {
    setBusy(true);
    setError(null);
    try {
      const before = useAuthStore.getState().state;
      const next = await client.login();
      acceptAuthSnapshot(cache, before, next);
      const current = useAuthStore.getState().state;
      if (current?.status === "pending" && current.pending)
        void host.openExternal(await deviceLoginUrl(client, current.pending.verificationUriComplete));
    } catch (e) {
      setError(e instanceof Error ? e.message : String(e));
    } finally {
      setBusy(false);
    }
  };

  const useLocally = async () => {
    setBusy(true);
    setError(null);
    try {
      // Before the switch, because it restarts the core. Analytics must never block or fail it.
      await Promise.race([
        client.trackFunnelEvent("onboarding_sign_in_skipped").catch(() => {}),
        new Promise((resolve) => setTimeout(resolve, 1000)),
      ]);
      await host.setLocalAuth?.(true);
    } catch (e) {
      setError(e instanceof Error ? e.message : String(e));
    } finally {
      setBusy(false);
    }
  };

  const pending = state?.status === "pending" ? state.pending : undefined;
  const cancelSignIn = async () => {
    setBusy(true);
    setError(null);
    try {
      await client.logout();
      const before = useAuthStore.getState().state;
      const next = await client.authState();
      acceptAuthSnapshot(cache, before, next);
    } catch (failure) {
      setError(failure instanceof Error ? failure.message : String(failure));
    } finally {
      setBusy(false);
    }
  };
  return (
    <div className="flex h-full items-center justify-center overflow-y-auto bg-bg p-6" style={{ alignItems: "safe center" }}>
      <div className="w-full max-w-sm rounded-2xl border border-border bg-panel p-6 shadow-xl">
        <div className="mb-2 flex items-center gap-2 text-lg font-semibold">
          <FabPlaneLogo />
          fabPlane
        </div>
        <div className="mb-5 text-xs text-muted">
          {host.setLocalAuth
            ? "Sign in with your fabPlane account, or use fabPlane on this computer without one."
            : "Sign in with your fabPlane account to start designing boards."}
        </div>
        {pending ? (
          <div className="space-y-3">
            <div className="text-xs text-muted">Approve this code in the browser at {pending.verificationUri}:</div>
            <div className="select-all rounded-lg border border-border bg-panel-2 py-3 text-center font-mono text-3xl tracking-[0.3em]">
              {pending.userCode}
            </div>
            <Button variant="primary" className="w-full" onClick={() => void (async () => host.openExternal(await deviceLoginUrl(client, pending.verificationUriComplete)))()}>
              Open browser
            </Button>
            <Button className="w-full" disabled={busy} onClick={() => void cancelSignIn()}>
              Cancel sign-in
            </Button>
            <div className="flex items-center justify-center gap-2 text-xs text-muted">
              <Spinner /> Waiting for approval... expires {new Date(pending.expiresAt).toLocaleTimeString()}
            </div>
          </div>
        ) : (
          <div className="space-y-3">
            <Button variant="primary" className="w-full" onClick={() => void loginWithDevice()} disabled={busy || !state}>
              {busy ? "Starting sign-in..." : "Sign in with fabPlane"}
            </Button>
            {devOptions && (
              <form
                className="space-y-3 border-t border-border pt-4"
                onSubmit={(e) => {
                  e.preventDefault();
                  void loginWithPassword();
                }}
              >
                <div className="text-[11px] leading-relaxed text-muted">{STAGING_PASSWORD_HINT}</div>
                <Input
                  type="text"
                  autoComplete="username"
                  inputMode="email"
                  placeholder="email or handle"
                  value={email}
                  onChange={(e) => setEmail(e.target.value)}
                  disabled={busy || !state}
                />
                <Input
                  type="password"
                  autoComplete="current-password"
                  placeholder="password"
                  value={password}
                  onChange={(e) => setPassword(e.target.value)}
                  disabled={busy || !state}
                />
                <Button className="w-full" type="submit" disabled={busy || !state || !email.trim() || !password}>
                  {busy ? "Signing in..." : "Sign in with password"}
                </Button>
                {!host.devBuild && (
                  <div className="text-center text-[11px] text-muted">
                    {isMac(host.platform) ? "\u2318L" : "Ctrl+L"} hides these options again.
                  </div>
                )}
              </form>
            )}
          </div>
        )}
        {(error || state?.error) && <div className="mt-3 text-xs text-danger">{error ?? state?.error}</div>}
        {host.setLocalAuth && (
          <div className="mt-5">
            <div className="mb-4 flex items-center gap-3 text-[11px] uppercase tracking-wider text-muted">
              <span className="h-px flex-1 bg-border" />
              or
              <span className="h-px flex-1 bg-border" />
            </div>
            <Button
              className="w-full shadow-sm"
              // Inline, because `cn` does not resolve conflicts with the Button's own size classes.
              style={{ height: 44, fontSize: 14, fontWeight: 600, borderRadius: 8 }}
              disabled={busy}
              onClick={() => void useLocally()}
            >
              Skip and run local mode
            </Button>
            <div className="mt-2 text-center text-[11px] text-muted">You can sign in later from the account menu.</div>
          </div>
        )}
        <UpdateNotice host={host} />
      </div>
    </div>
  );
}
