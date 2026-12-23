/** IPC for remote mills. Renderer input is a link the user typed, a name, or an id and an action. */
import { BrowserWindow, dialog, ipcMain } from "electron";
import { z } from "zod/v4";
import { REMOTE_MILL_CHANNELS, RemoteMillJobAction, type RemoteMillsState } from "@fabdesk/protocol";
import type { RemoteMills } from "./mill-remote";

const Id = z.string().regex(/^[\w-]{1,64}$/);

export function registerRemoteMillIpc(mills: RemoteMills): void {
  const C = REMOTE_MILL_CHANNELS;
  ipcMain.handle(C.state, () => mills.getState());
  ipcMain.handle(C.add, (_e, link: unknown) => mills.add(z.string().max(1000).parse(link)));
  ipcMain.handle(C.rename, (_e, id: unknown, name: unknown) => mills.rename(Id.parse(id), z.string().max(200).parse(name)));
  ipcMain.handle(C.remove, (_e, id: unknown) => mills.remove(Id.parse(id)));
  ipcMain.handle(C.jobAction, (_e, id: unknown, job: unknown, action: unknown) =>
    mills.jobAction(Id.parse(id), Id.parse(job), RemoteMillJobAction.parse(action)),
  );
  ipcMain.handle(C.discovery, (_e, on: unknown) => mills.setDiscovery(z.boolean().parse(on)));
  ipcMain.handle(C.ask, (_e, id: unknown) => mills.ask(Id.parse(id)));
  ipcMain.handle(C.stopAsking, () => mills.stopAsking());
  ipcMain.handle(C.sendJob, async (e, rawId: unknown) => {
    const id = Id.parse(rawId);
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
    return picked.canceled || picked.filePaths.length === 0 ? mills.getState() : mills.sendFiles(id, picked.filePaths);
  });
}

export function broadcastRemoteMillState(state: RemoteMillsState): void {
  for (const win of BrowserWindow.getAllWindows()) {
    if (!win.isDestroyed()) win.webContents.send(REMOTE_MILL_CHANNELS.changed, state);
  }
}
