/**
 * Finds fab_mill job servers that announce themselves on the local network (mDNS / DNS-SD,
 * `_fabmill._tcp`). Anyone on the network can announce anything, so what comes back is only a name
 * and an address to show: nothing is trusted or contacted until the user picks one.
 */
import { isIPv4 } from "node:net";
import { Bonjour, type Browser, type Service } from "bonjour-service";

export interface FoundMill {
  id: string;
  name: string;
  host: string;
  port: number;
}

/** Starts looking; returns a function that stops. */
export type FindMills = (on: { changed(found: FoundMill[]): void; failed(): void }) => () => void;

const MAX_FOUND = 20;
const ASK_AGAIN_MS = 15_000;
/** Gone after this many unanswered questions; one lost packet is normal on Wi-Fi. */
const MISSES = 3;

export function foundMill(s: Pick<Service, "port" | "txt" | "referer">): FoundMill | null {
  const txt = (s.txt ?? {}) as Record<string, unknown>;
  const id = String(txt["id"] ?? "");
  // The packet's sender, not the advertised list: that also names container and VPN addresses.
  const host = s.referer?.address ?? "";
  if (!/^[0-9a-f]{16}$/.test(id) || !isIPv4(host) || !Number.isInteger(s.port) || s.port < 1 || s.port > 65535) return null;
  const name = String(txt["name"] ?? "").replace(/[\u0000-\u001f\u007f-\u009f\u200b-\u200f\u202a-\u202e\u2066-\u2069]/g, "").trim().slice(0, 80);
  return { id, name: name || host, host, port: s.port };
}

export const findMillsOnNetwork: FindMills = (on) => {
  const found = new Map<string, { mill: FoundMill; round: number }>();
  const bonjour = new Bonjour({}, () => on.failed());
  let browser: Browser | null = null;
  let round = 0;
  const changed = () => on.changed([...found.values()].map((f) => f.mill).sort((a, b) => a.name.localeCompare(b.name)));
  const up = (s: Service) => {
    const mill = foundMill(s);
    if (!mill || (!found.has(mill.id) && found.size >= MAX_FOUND)) return;
    found.set(mill.id, { mill, round });
    changed();
  };
  // A browser reports each server once and never notices one that vanished without a goodbye or
  // moved to another address, so every round asks with a new one.
  const ask = () => {
    round++;
    browser?.stop();
    browser = bonjour.find({ type: "fabmill" });
    browser.on("up", up);
    browser.on("down", (s: Service) => {
      const mill = foundMill(s);
      if (mill && found.delete(mill.id)) changed();
    });
    const gone = [...found].filter(([, f]) => round - f.round > MISSES);
    for (const [id] of gone) found.delete(id);
    if (gone.length) changed();
  };
  ask();
  const timer = setInterval(ask, ASK_AGAIN_MS);
  timer.unref();
  return () => {
    clearInterval(timer);
    browser?.stop();
    bonjour.destroy();
  };
};
