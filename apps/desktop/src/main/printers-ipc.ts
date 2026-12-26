/** IPC for 3D printers. The renderer names a printer and an action; files are picked here. */
import { BrowserWindow, dialog, ipcMain } from "electron";
import { z } from "zod/v4";
import { AddPrinter, AddPrintServer, PRINTER_CHANNELS, PrinterAction, type PrintersState, type SentFile } from "@fabdesk/protocol";
import type { Printers } from "./printers";

const Id = z.string().regex(/^[\w-]{1,80}$/);

export function registerPrintersIpc(printers: Printers): void {
  const C = PRINTER_CHANNELS;
  ipcMain.handle(C.state, () => printers.getState());
  ipcMain.handle(C.add, (_e, to: unknown) => printers.add(AddPrinter.parse(to)));
  ipcMain.handle(C.addServer, (_e, to: unknown) => printers.addServer(AddPrintServer.parse(to)));
  ipcMain.handle(C.rename, (_e, id: unknown, name: unknown) => printers.rename(Id.parse(id), z.string().max(200).parse(name)));
  ipcMain.handle(C.remove, (_e, id: unknown) => printers.remove(Id.parse(id)));
  ipcMain.handle(C.act, (_e, id: unknown, action: unknown) => printers.act(Id.parse(id), PrinterAction.parse(action)));
  ipcMain.handle(C.sendFile, async (e, rawId: unknown): Promise<SentFile> => {
    const id = Id.parse(rawId);
    const win = BrowserWindow.fromWebContents(e.sender);
    const options = {
      title: "Send a file to the printer",
      message: "Choose a sliced file from Bambu Studio or OrcaSlicer",
      buttonLabel: "Send",
      properties: ["openFile"] as Array<"openFile">,
      filters: [{ name: "Sliced prints", extensions: ["3mf", "gcode"] }],
    };
    const picked = win ? await dialog.showOpenDialog(win, options) : await dialog.showOpenDialog(options);
    const path = picked.filePaths[0];
    if (picked.canceled || !path) return "cancelled";
    return printers.sendFile(id, path);
  });
}

export function broadcastPrintersState(state: PrintersState): void {
  for (const win of BrowserWindow.getAllWindows()) {
    if (!win.isDestroyed()) win.webContents.send(PRINTER_CHANNELS.changed, state);
  }
}
