/** IPC for the remote mill. Renderer input is a link the user typed, or a job id and an action. */
import { BrowserWindow, dialog, ipcMain } from "electron";
import { z } from "zod/v4";
import { REMOTE_MILL_CHANNELS, RemoteMillJobAction, type RemoteMillState } from "@fabdesk/protocol";
import type { RemoteMill } from "./mill-remote";

export function registerRemoteMillIpc(mill: RemoteMill): void {
  ipcMain.handle(REMOTE_MILL_CHANNELS.state, () => mill.getState());
  ipcMain.handle(REMOTE_MILL_CHANNELS.pair, (_e, link: unknown) => mill.pair(z.string().max(1000).parse(link)));
  ipcMain.handle(REMOTE_MILL_CHANNELS.unpair, () => mill.unpair());
  ipcMain.handle(REMOTE_MILL_CHANNELS.jobAction, (_e, id: unknown, action: unknown) =>
    mill.jobAction(z.string().regex(/^[\w-]{1,64}$/).parse(id), RemoteMillJobAction.parse(action)),
  );
  ipcMain.handle(REMOTE_MILL_CHANNELS.sendJob, async (e) => {
    const win = BrowserWindow.fromWebContents(e.sender);
    const options = {
      title: "Send a job to the mill",
      message: "Choose a G-code file, a zip of Gerbers, or all Gerber and drill files of one board",
      buttonLabel: "Send",
      properties: ["openFile", "multiSelections"] as Array<"openFile" | "multiSelections">,
      filters: [
        { name: "Mill jobs", extensions: ["gcode", "nc", "ngc", "cnc", "tap", "zip", "gbr", "gtl", "gbl", "gm1", "gko", "drl", "xln", "exc"] },
        { name: "All files", extensions: ["*"] },
      ],
    };
    const picked = win ? await dialog.showOpenDialog(win, options) : await dialog.showOpenDialog(options);
    return picked.canceled || picked.filePaths.length === 0 ? mill.getState() : mill.sendFiles(picked.filePaths);
  });
}

export function broadcastRemoteMillState(state: RemoteMillState): void {
  for (const win of BrowserWindow.getAllWindows()) {
    if (!win.isDestroyed()) win.webContents.send(REMOTE_MILL_CHANNELS.changed, state);
  }
}
