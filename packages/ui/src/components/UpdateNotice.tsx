import { useState } from "react";
import type { HostAdapter } from "@fabdesk/client-core";
import { UpdateBadgeView, useUpdateState } from "./UpdateBadge";

const link = "cursor-pointer underline underline-offset-2 hover:text-fg disabled:cursor-default disabled:no-underline";

/**
 * Updates for the screens before the workspace (sign-in, core failure), so a bug there never leaves
 * someone on a version they cannot get off. Takes the host as a prop and must not touch the core:
 * the core may be what is broken.
 */
export function UpdateNotice({ host }: { host: HostAdapter }) {
  const { result, dl } = useUpdateState(host);
  const [checking, setChecking] = useState(false);
  const [checked, setChecked] = useState(false);
  const [failed, setFailed] = useState(false);
  if (!host.updateStatus || !host.checkForUpdates) return null;

  const check = async () => {
    setChecking(true);
    setFailed(false);
    try {
      // The result itself arrives through onUpdateStatus.
      await host.checkForUpdates?.();
      setChecked(true);
    } catch {
      setFailed(true);
    } finally {
      setChecking(false);
    }
  };

  const available = Boolean(result?.updateAvailable && result.latest);
  const checkFailed = failed || Boolean(result?.error);
  const downloadPage = result?.downloadPageUrl;
  return (
    <div className="mt-5 flex flex-wrap items-center justify-center gap-x-2 gap-y-1 border-t border-border pt-4 text-[11px] text-muted" role="status">
      {result && <span>Version {result.currentVersion}</span>}
      {available ? (
        <UpdateBadgeView host={host} result={result} dl={dl} />
      ) : (
        <>
          {!checking && checkFailed && <span>Could not check for updates.</span>}
          {!checking && !checkFailed && checked && <span>You have the latest version.</span>}
          <button type="button" className={link} disabled={checking} onClick={() => void check()}>
            {checking ? "Checking for updates..." : checkFailed ? "Try again" : "Check for updates"}
          </button>
        </>
      )}
      {downloadPage && (available ? dl.state === "error" : checkFailed && !checking) && (
        <button type="button" className={link} onClick={() => void host.openExternal(downloadPage)}>
          Download page
        </button>
      )}
    </div>
  );
}
