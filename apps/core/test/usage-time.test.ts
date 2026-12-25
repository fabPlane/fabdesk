import { expect, test } from "bun:test";
import { UsageTime, type UsageSeconds } from "../src/usage-time";

function setup() {
  const sent: UsageSeconds[] = [];
  const state = { now: 1_000_000, allowed: true };
  const usage = new UsageTime({ allowed: () => state.allowed, send: (u) => sent.push(u), now: () => state.now });
  return { sent, state, usage };
}

test("overlapping agent runs count once and sleep is not counted", () => {
  const { sent, state, usage } = setup();
  usage.runStarted("a");
  state.now += 10_000;
  usage.runStarted("b");
  state.now += 10_000;
  usage.runEnded("a");
  state.now += 5_000;
  usage.runEnded("b");
  state.now += 20_000;
  usage.flush();
  expect(sent).toEqual([{ active_seconds: 0, open_seconds: 0, agent_seconds: 25 }]);
  usage.runStarted("c");
  state.now += 8 * 60 * 60_000;
  usage.runEnded("c");
  usage.close();
  expect(sent[1]!.agent_seconds).toBe(30);
});

test("open-only time waits for an hour or for close", () => {
  const { sent, usage } = setup();
  usage.add({ activeSeconds: 0, openSeconds: 1_800 });
  usage.flush();
  expect(sent).toEqual([]);
  usage.add({ activeSeconds: 0, openSeconds: 1_800 });
  usage.flush();
  usage.add({ activeSeconds: 0, openSeconds: 60 });
  usage.close();
  expect(sent.map((u) => u.open_seconds)).toEqual([3_600, 60]);
});

test("time while opted out is never sent, even after opting back in", () => {
  const { sent, state, usage } = setup();
  usage.add({ activeSeconds: 30, openSeconds: 30 });
  state.allowed = false;
  usage.clear();
  usage.runStarted("a");
  usage.add({ activeSeconds: 30, openSeconds: 30 });
  state.now += 10_000;
  usage.runEnded("a");
  state.allowed = true;
  usage.close();
  expect(sent).toEqual([]);
});
