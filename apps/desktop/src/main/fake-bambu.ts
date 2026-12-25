/** Test stand-in for a Bambu Lab printer: MQTT and FTPS over TLS with a self-signed certificate. */
import { execFileSync } from "node:child_process";
import { mkdtempSync, readFileSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { createServer, type Server, type TLSSocket } from "node:tls";
import mqttPacket from "mqtt-packet";

export interface FakeBambuOptions {
  serial?: string;
  code?: string;
  mqttPort?: number;
  ftpPort?: number;
  host?: string;
  /** `false`: like current firmware without Developer Mode, commands are refused. `"silent"`: no reply. */
  control?: boolean | "silent";
}

export function certificate(serial: string): { key: Buffer; cert: Buffer } {
  const dir = mkdtempSync(join(tmpdir(), "fake-bambu-"));
  try {
    execFileSync("openssl", ["req", "-x509", "-newkey", "rsa:2048", "-nodes", "-days", "2", "-subj", `/CN=${serial}`, "-keyout", join(dir, "k"), "-out", join(dir, "c")], { stdio: "ignore" });
    return { key: readFileSync(join(dir, "k")), cert: readFileSync(join(dir, "c")) };
  } finally {
    rmSync(dir, { recursive: true, force: true });
  }
}

const listen = (s: Server, port = 0, host = "127.0.0.1") => new Promise<number>((r) => s.listen(port, host, () => r((s.address() as { port: number }).port)));

export async function fakeBambu(o: FakeBambuOptions = {}, tls = certificate(o.serial ?? "01P00A000000001")) {
  const serial = o.serial ?? "01P00A000000001";
  const f = {
    serial,
    tls,
    code: o.code ?? "12345678",
    control: (o.control ?? true) as boolean | "silent",
    status: { gcode_state: "IDLE", mc_percent: 0, nozzle_temper: 25.4, bed_temper: 24.9 } as Record<string, unknown>,
    commands: [] as string[],
    logins: [] as string[],
    files: new Map<string, Buffer>(),
    mqttPort: 0,
    ftpPort: 0,
    /** Changes the status and reports only the change, as the P1 and A1 do. */
    report(change: Record<string, unknown>) {
      Object.assign(f.status, change);
      for (const c of clients) publish(c, { print: { command: "push_status", ...change } });
    },
    drop: () => {
      for (const c of clients) c.destroy();
    },
    stop: () => {
      f.drop();
      mqtt.close();
      ftp.close();
    },
  };
  const clients = new Set<TLSSocket>();
  const publish = (c: TLSSocket, body: unknown) => c.write(mqttPacket.generate({ cmd: "publish", topic: `device/${serial}/report`, payload: JSON.stringify(body), qos: 0, dup: false, retain: false }));
  const options = { ...tls, maxVersion: "TLSv1.2" as const };

  const mqtt = createServer(options, (c) => {
    const parser = mqttPacket.parser();
    c.on("error", () => {});
    c.on("close", () => clients.delete(c));
    c.on("data", (d) => parser.parse(d));
    parser.on("packet", (p) => {
      if (p.cmd === "connect") {
        f.logins.push(`${p.username}:${p.password}`);
        const ok = p.username === "bblp" && String(p.password) === f.code;
        c.write(mqttPacket.generate({ cmd: "connack", returnCode: ok ? 0 : 5, sessionPresent: false }));
        if (!ok) c.end();
      } else if (p.cmd === "subscribe") {
        clients.add(c);
        c.write(mqttPacket.generate({ cmd: "suback", messageId: p.messageId!, granted: [0] }));
      } else if (p.cmd === "pingreq") c.write(mqttPacket.generate({ cmd: "pingresp" }));
      else if (p.cmd === "publish" && p.topic === `device/${serial}/request`) {
        const body = JSON.parse(String(p.payload)) as { pushing?: unknown; print?: { command: string; sequence_id: string } };
        if (body.pushing) publish(c, { print: { command: "push_status", ...f.status } });
        if (body.print) {
          f.commands.push(body.print.command);
          if (f.control === "silent") return;
          publish(c, { print: { ...body.print, ...(f.control ? { result: "success" } : { result: "failed", reason: "mqtt message verify failed" }) } });
          const next = { pause: "PAUSE", resume: "RUNNING", stop: "FAILED" }[body.print.command];
          if (f.control && next) f.report({ gcode_state: next });
        }
      }
    });
  });

  const ftp = createServer(options, (c) => {
    let user = "";
    let ok = false;
    let data: Promise<Buffer> | null = null;
    const say = (s: string) => c.write(`${s}\r\n`);
    c.on("error", () => {});
    say("220 ready");
    c.on("data", async (d) => {
      for (const line of d.toString().split("\r\n").filter(Boolean)) {
        const [cmd = "", ...rest] = line.split(" ");
        const arg = rest.join(" ");
        if (cmd === "USER") {
          user = arg;
          say("331 password");
        } else if (cmd === "PASS") {
          ok = user === "bblp" && arg === f.code;
          say(ok ? "230 in" : "530 no");
        } else if (!ok) say("530 no");
        else if (cmd === "PASV" || cmd === "EPSV") {
          const s = createServer(options);
          data = new Promise((resolve) =>
            s.once("secureConnection", (x) => {
              const parts: Buffer[] = [];
              x.on("data", (b) => parts.push(b));
              x.on("end", () => {
                x.end();
                s.close();
                resolve(Buffer.concat(parts));
              });
            }),
          );
          const port = await listen(s, 0, o.host);
          say(cmd === "EPSV" ? `229 ok (|||${port}|)` : `227 ok (127,0,0,1,${port >> 8},${port & 255})`);
        } else if (cmd === "STOR") {
          say("150 go");
          f.files.set(arg, await data!);
          say("226 done");
        } else if (cmd === "SIZE") say(f.files.has(arg) ? `213 ${f.files.get(arg)!.length}` : "550 none");
        else if (cmd === "FEAT") say("211 end");
        else say("200 ok");
      }
    });
  });
  f.mqttPort = await listen(mqtt, o.mqttPort, o.host);
  f.ftpPort = await listen(ftp, o.ftpPort, o.host);
  return f;
}
