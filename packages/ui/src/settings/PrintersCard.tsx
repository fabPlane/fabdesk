import type { Printer, PrinterAction, PrintersBridge, PrintersState, SentFile } from "@fabdesk/protocol";
import { useState } from "react";
import { Badge, Button, Input } from "../components/ui";
import { printerView } from "./printers";
import { ipcErrorText, JobProgress, useBridgeState, useCall } from "./RemoteMillsCard";

/** Absent in the web and mobile hosts, and in desktop builds older than the feature. */
export function desktopPrintersBridge(): PrintersBridge | undefined {
  if (typeof window === "undefined") return undefined;
  return (window as unknown as { fabdesk?: { printers?: PrintersBridge } }).fabdesk?.printers;
}

const SENT: Record<SentFile, string | null> = {
  stored: "The file is on the printer. Choose the filament and start it on the printer's screen.",
  queued: "The file is in Bambuddy's queue for this printer.",
  cancelled: null,
};

export function PrintersCard({ bridge, initialState, initialForm = null }: { bridge: PrintersBridge; initialState?: PrintersState; initialForm?: "printer" | "server" | null }) {
  const { state, setState, loadError } = useBridgeState(bridge, initialState);
  const { busy, error, run } = useCall(setState);
  const [form, setForm] = useState(initialForm);
  const [host, setHost] = useState("");
  const [secret, setSecret] = useState("");
  const [name, setName] = useState("");
  const open = (next: "printer" | "server" | null) => {
    setForm(next);
    setHost("");
    setSecret("");
    setName("");
  };
  const row = (p: Printer) => <PrinterRow key={p.id} printer={p} bridge={bridge} setState={setState} />;
  const direct = state?.printers.filter((p) => !p.serverId) ?? [];

  return (
    <div className="rounded-lg border border-border p-3" data-testid="printers">
      <div className="mb-1 text-sm font-medium">3D printers</div>
      <p className="text-xs leading-5 text-muted">
        Watch Bambu Lab printers and send them sliced files over your own network. Add each printer, or add a Bambuddy server to get all of its printers.
      </p>

      {direct.length > 0 && <ul className="mt-3 space-y-2">{direct.map(row)}</ul>}
      {state?.servers.map((s) => {
        const own = state.printers.filter((p) => p.serverId === s.id);
        return (
          <section key={s.id} className="mt-3" aria-label={s.name} data-testid="print-server">
            <div className="flex flex-wrap items-center gap-2 text-xs">
              <span className="font-medium">{s.name}</span>
              <Badge tone={s.connection === "online" ? "success" : s.connection === "connecting" ? "warning" : "danger"}>
                {{ online: "Connected", connecting: "Connecting…", offline: "Not answering", unauthorized: "Access refused" }[s.connection]}
              </Badge>
              <Button size="sm" variant="ghost" className="ml-auto" disabled={busy !== null} onClick={() => void run("remove", () => bridge.remove(s.id))}>
                Remove server
              </Button>
            </div>
            {s.message && <p role="alert" className="mt-1 text-xs text-warning">{s.message}</p>}
            {s.connection === "online" && own.length === 0 && <p className="mt-1 text-xs text-muted">No printers in Bambuddy yet.</p>}
            <ul className="mt-2 space-y-2">{own.map(row)}</ul>
          </section>
        );
      })}

      {form === null ? (
        <div className="mt-3 flex gap-2">
          <Button size="sm" variant="primary" onClick={() => open("printer")}>Add printer</Button>
          <Button size="sm" variant="secondary" onClick={() => open("server")}>Add Bambuddy server</Button>
        </div>
      ) : (
        <form
          className="mt-3 space-y-2 rounded-md border border-border p-3"
          onSubmit={(e) => {
            e.preventDefault();
            const call = form === "printer" ? () => bridge.add({ host, accessCode: secret, name }) : () => bridge.addServer({ url: host, apiKey: secret });
            void run("add", call).then((ok) => ok && open(null));
          }}
        >
          <Input
            autoFocus
            spellCheck={false}
            aria-label={form === "printer" ? "Printer address" : "Bambuddy address"}
            placeholder={form === "printer" ? "IP address, for example 192.168.1.40" : "Address, for example http://192.168.1.5:8000"}
            value={host}
            onChange={(e) => setHost(e.target.value)}
          />
          <Input
            type="password"
            autoComplete="off"
            aria-label={form === "printer" ? "Access code" : "API key"}
            placeholder={form === "printer" ? "Access code" : "API key (leave empty if Bambuddy has no sign-in)"}
            value={secret}
            onChange={(e) => setSecret(e.target.value)}
          />
          {form === "printer" && <Input aria-label="Printer name" placeholder="Name (optional)" maxLength={80} value={name} onChange={(e) => setName(e.target.value)} />}
          <p className="text-xs leading-5 text-muted">
            {form === "printer"
              ? "Both are on the printer's screen, in its network or LAN settings. Watching works with the access code alone. On current firmware, pausing and cancelling from here also needs LAN Only mode with Developer Mode, which disconnects the printer from Bambu's cloud."
              : "Make the key in Bambuddy's settings. It needs to read status; allow queueing, the library and printer control too if you want to send files and pause prints from here."}
          </p>
          <div className="flex gap-2">
            <Button type="submit" size="sm" variant="primary" disabled={!host.trim() || (form === "printer" && !secret.trim()) || busy !== null}>
              {busy === "add" ? "Connecting…" : "Add"}
            </Button>
            <Button size="sm" variant="ghost" onClick={() => open(null)}>Close</Button>
          </div>
        </form>
      )}
      {(error ?? loadError ?? state?.message) && <p role="alert" className="mt-2 text-xs text-danger">{error ?? loadError ?? state?.message}</p>}
    </div>
  );
}

function PrinterRow({ printer: p, bridge, setState }: { printer: Printer; bridge: PrintersBridge; setState: (s: PrintersState) => void }) {
  const { busy, error, run } = useCall(setState);
  const [name, setName] = useState<string | null>(null);
  const [confirming, setConfirming] = useState(false);
  const [sending, setSending] = useState(false);
  const [note, setNote] = useState<{ text: string; bad: boolean } | null>(null);
  const view = printerView(p);
  const online = p.connection === "online";
  const temperatures = [p.nozzle !== undefined ? `nozzle ${p.nozzle} °C` : "", p.bed !== undefined ? `bed ${p.bed} °C` : ""].filter(Boolean).join(" · ");
  const act = (action: PrinterAction) => {
    setConfirming(false);
    void run(action, () => bridge.act(p.id, action));
  };
  const send = async () => {
    setSending(true);
    setNote(null);
    try {
      const text = SENT[await bridge.sendFile(p.id)];
      if (text) setNote({ text, bad: false });
    } catch (e) {
      setNote({ text: ipcErrorText(e), bad: true });
    } finally {
      setSending(false);
    }
  };
  return (
    <li className="rounded-md border border-border p-3 text-xs" data-testid="printer" data-activity={p.activity} data-connection={p.connection}>
      <div className="flex flex-wrap items-center gap-2">
        {name === null ? (
          <span className="text-sm font-medium">{p.name}</span>
        ) : (
          <form
            className="flex gap-1"
            onSubmit={(e) => {
              e.preventDefault();
              void run("rename", () => bridge.rename(p.id, name)).then((ok) => ok && setName(null));
            }}
          >
            <Input aria-label="Printer name" autoFocus maxLength={80} value={name} onChange={(e) => setName(e.target.value)} />
            <Button type="submit" size="sm" variant="secondary">Save</Button>
          </form>
        )}
        <Badge tone={view.tone}>{view.label}</Badge>
        <span className="text-muted">{[p.model, p.address, online ? temperatures : ""].filter(Boolean).join(" · ")}</span>
      </div>
      {online && p.job && view.showProgress && (
        <div className="mt-2">
          <span className="font-medium">{p.job.name}</span> <span className="text-muted">{view.detail}</span>
          <JobProgress job={p.job} />
        </div>
      )}
      {online && !view.showProgress && view.detail && <p className="mt-1 text-muted">{view.detail}</p>}
      {!online && p.lastSeen && <p className="mt-1 text-muted">Last seen {new Date(p.lastSeen).toLocaleTimeString()}</p>}
      {(error ?? p.message) && <p role="alert" className={`mt-1 ${error ? "text-danger" : "text-warning"}`}>{error ?? p.message}</p>}
      {note && <p role="status" className={`mt-1 ${note.bad ? "text-danger" : "text-muted"}`}>{note.text}</p>}
      <div className="mt-2 flex flex-wrap gap-2">
        {view.actions.map((a) =>
          a === "cancel" ? (
            <Button key={a} size="sm" variant="danger" disabled={busy !== null} onClick={() => (confirming ? act(a) : setConfirming(true))}>
              {confirming ? "Really cancel this print?" : "Cancel print"}
            </Button>
          ) : (
            <Button key={a} size="sm" variant="secondary" disabled={busy !== null} onClick={() => act(a)}>
              {a === "pause" ? "Pause" : "Resume"}
            </Button>
          ),
        )}
        <Button size="sm" variant="secondary" disabled={!online || sending} onClick={() => void send()}>
          {sending ? "Sending…" : "Send file…"}
        </Button>
        {!p.serverId && (
          <>
            <Button size="sm" variant="ghost" disabled={busy !== null} onClick={() => setName(name === null ? p.name : null)}>
              {name === null ? "Rename" : "Keep name"}
            </Button>
            <Button size="sm" variant="ghost" disabled={busy !== null} onClick={() => void run("remove", () => bridge.remove(p.id))}>
              Remove
            </Button>
          </>
        )}
      </div>
    </li>
  );
}
