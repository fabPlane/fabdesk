import { expect, test } from "bun:test";
import { hostFill } from "../src/tools/board-lastmile-actions";
test("hostFill forwards saved widths through bridge settings for both host routers", async () => {
  const calls: any[] = [];
  const ctx: any = {
    services: {
      design: {
        route: async (...a: any[]) => {
          calls.push(a);
          return { message: "routed" };
        },
      },
    },
  };
  const perNet = [{ net: "N", widthMm: 0.5 }];
  for (const router of ["fab_router", "freerouting"]) {
    await hostFill(ctx, {} as never)(router, "candidate", {
      signal: new AbortController().signal,
      timeoutMs: 1000,
      perNet,
    });
    expect(calls.at(-1)[1]).toEqual({ router, maxTimeMs: 1000, settings: { perNet } });
  }
});
