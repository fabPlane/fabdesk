import { expect, test } from "bun:test";
import { SAMPLE_MS, UsageSampler, type UsageReport } from "./usage-sampler";

function setup() {
  const reports: UsageReport[] = [];
  const state = { now: 0, open: true, focused: true, idle: 0, accept: true };
  const sampler = new UsageSampler({
    windowOpen: () => state.open,
    windowFocused: () => state.focused,
    idleSeconds: () => state.idle,
    now: () => state.now,
    report: async (usage) => {
      if (state.accept) reports.push(usage);
      return state.accept;
    },
  });
  const step = (ms = SAMPLE_MS) => {
    state.now += ms;
    sampler.sample();
  };
  return { reports, state, sampler, step };
}

test("only focused time with recent input is active", async () => {
  const { reports, state, sampler, step } = setup();
  step();
  state.idle = 60;
  step();
  state.idle = 0;
  state.focused = false;
  step();
  state.open = false;
  step();
  await sampler.report();
  expect(reports).toEqual([{ since: 0, activeSeconds: 15, openSeconds: 45 }]);
});

test("sleep is not counted and nothing open sends nothing", async () => {
  const { reports, state, sampler, step } = setup();
  step(8 * 60 * 60_000);
  await sampler.report();
  state.open = false;
  step();
  await sampler.report();
  expect(reports).toEqual([{ since: 0, activeSeconds: 30, openSeconds: 30 }]);
});

test("time the core did not take is kept for the next report", async () => {
  const { reports, state, sampler, step } = setup();
  state.accept = false;
  step();
  await sampler.report();
  state.accept = true;
  step();
  await sampler.report();
  expect(reports).toEqual([{ since: 0, activeSeconds: 30, openSeconds: 30 }]);
});

test("each report starts where the last one's samples ended", async () => {
  const { reports, state, sampler, step } = setup();
  step();
  state.now += 5_000;
  await sampler.report();
  step(10_000);
  await sampler.report();
  expect(reports.map((r) => [r.since, r.openSeconds])).toEqual([[0, 15], [SAMPLE_MS, 15]]);
});
