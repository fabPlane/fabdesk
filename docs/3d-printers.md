# 3D printers

Settings → Add-ons → **3D printers** watches Bambu Lab printers and sends them sliced files, without Bambu's cloud.
Active prints are shown on Home under **Running now**, together with the remote mills. Desktop app only.

There are two ways to add printers, and they can be mixed:

- **Add printer**: its IP address and access code, both on the printer's screen. Repeat for each printer.
- **Add Bambuddy server**: the address of a [Bambuddy](https://github.com/maziggy/bambuddy) server and an API key from its
  settings. All of its printers appear, and follow what is added or removed there. A printer added both ways is shown once on Home.

| | Printer added directly | Through Bambuddy |
| --- | --- | --- |
| Status and progress | Yes | Yes |
| Pause, resume, cancel | Needs Developer Mode on current firmware | Needs a key that may control printers; Bambuddy itself has the same Developer Mode limit |
| Send file… | Copies it to the printer. Start it on the printer's screen, where the filament is chosen | Adds it to that printer's queue. Bambuddy decides when it starts |

[Developer Mode](https://wiki.bambulab.com/en/knowledge-sharing/enable-developer-mode) is part of LAN Only mode and
disconnects the printer from Bambu's cloud. Files must be sliced (`.gcode.3mf` or `.gcode`).

## How it works

- `apps/desktop/src/main/bambu-printer.ts` keeps one MQTT connection (port 8883) per printer and copies files over FTPS
  (port 990). Both log in as `bblp` with the access code. P1 and A1 printers report only what changed, so changes are merged.
- Printer certificates carry the serial number but no public signature. The one seen when the printer is added is remembered,
  and the access code is never sent to a device that shows another. Adding a printer trusts what answers at that address then.
- `bambuddy.ts` reads `/api/v1/printers/` and each printer's status every three seconds.
- `<userData>/addons/printers.json` (mode 0600) holds the access codes and API keys. The renderer never receives them.
- When a printer stops answering, its last known state stays on screen, marked as such. Prints do not depend on this app.
- Bambuddy keeps the last status of a printer it has lost, even for weeks. It is shown only for an hour after this app saw that
  printer connected, so an old print does not appear on Home.
- A command that the printer does not confirm is reported as such, never as done.

## Testing

`fake-bambu.ts` is a stand-in printer (MQTT and FTPS over TLS; needs the `openssl` command). It reports to a real Bambuddy
as well. Do not test against a real printer from an automated run.
