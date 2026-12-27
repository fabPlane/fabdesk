import { describe, expect, test } from "bun:test";
import { hardware, ProcessSampler } from "../bench/chromium";

describe("hardware", () => {
  // `darwin` on a machine without sysctl/sw_vers covers the missing-command path too.
  test.each(["linux", "win32", "darwin"] as const)("describes the machine on %s without throwing", (platform) => {
    const h = hardware(platform);
    for (const v of [h.model, h.chip, h.cores, h.os]) expect(v).not.toBe("");
    expect(h.memoryGiB).toBeGreaterThan(0);
  });
});

describe("ProcessSampler", () => {
  test("cancel stops sampling and can be repeated", async () => {
    let samples = 0;
    class Counting extends ProcessSampler {
      protected override sample(): void {
        samples++;
      }
    }
    const sampler = new Counting(process.pid, 5);
    sampler.start();
    await Bun.sleep(40);
    sampler.cancel();
    sampler.cancel();
    const stopped = samples;
    expect(stopped).toBeGreaterThan(1);
    await Bun.sleep(40);
    expect(samples).toBe(stopped);
  });
});
