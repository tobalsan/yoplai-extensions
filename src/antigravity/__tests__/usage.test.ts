import { expect, test } from "vitest";
import { parseUsage } from "../usage.js";

const bucket = (id: string, window: string, remaining: unknown, reset: unknown = "2026-12-13T14:09:03Z", extra = {}) => ({
  id, name: `${window} limit`, window, remaining_fraction: remaining, reset_time: reset, ...extra,
});
const report = (groups: unknown[], over: Record<string, unknown> = {}) => JSON.stringify({
  status: "SUCCESS", command: { name: "usage", data: { groups } }, ...over,
});
const gemini = { name: "Gemini Models", buckets: [bucket("g-w", "weekly", 0.75), bucket("g-5", "5h", 0.9, "2026-12-06T19:09:03Z")] };
const thirdParty = { name: "Claude and GPT models", buckets: [bucket("t-w", "weekly", 1), bucket("t-5", "5h", 0.5)] };

test("maps both groups with five-hour and weekly windows", () => {
  expect(parseUsage(report([gemini, thirdParty]))).toEqual({
    groups: [
      { id: "gemini", label: "Gemini", windows: [
        { kind: "weekly", usedPercent: 25, resetAt: 1797170943, windowSeconds: 604800 },
        { kind: "five-hour", usedPercent: 10, resetAt: 1796584143, windowSeconds: 18000 },
      ] },
      { id: "claude-gpt", label: "Claude/GPT", windows: [
        { kind: "weekly", usedPercent: 0, resetAt: 1797170943, windowSeconds: 604800 },
        { kind: "five-hour", usedPercent: 50, resetAt: 1797170943, windowSeconds: 18000 },
      ] },
    ],
  });
});

test("a weekly-only plan yields a group with the weekly window only", () => {
  const result = parseUsage(report([{ name: "Gemini Models", buckets: [bucket("g-w", "weekly", 0.4)] }]));
  expect(result?.groups[0]?.windows.map((w) => w.kind)).toEqual(["weekly"]);
});

test("skips a disabled bucket, and a group left with no bucket gets no ring", () => {
  const result = parseUsage(report([
    { name: "Gemini Models", buckets: [bucket("g-w", "weekly", 0.4), bucket("g-5", "5h", 0, undefined, { disabled: true })] },
    { name: "Claude and GPT models", buckets: [bucket("t-w", "weekly", 0, undefined, { disabled: true })] },
  ]));
  expect(result?.groups.map((g) => [g.id, g.windows.length])).toEqual([["gemini", 1]]);
});

test.each([
  ["missing remaining_fraction", bucket("a", "weekly", undefined)],
  ["non-finite remaining_fraction", bucket("a", "weekly", "lots")],
  ["unparsable reset_time", bucket("a", "weekly", 0.5, "tomorrow")],
  ["unknown window", bucket("a", "monthly", 0.5)],
])("skips a bucket with %s", (_name, bad) => {
  expect(parseUsage(report([{ name: "Gemini Models", buckets: [bad] }]))).toBeUndefined();
});

test("clamps an out-of-range remaining_fraction", () => {
  const result = parseUsage(report([{ name: "Gemini Models", buckets: [bucket("a", "weekly", 1.5), bucket("b", "5h", -1)] }]));
  expect(result?.groups[0]?.windows.map((w) => w.usedPercent)).toEqual([0, 100]);
});

test("falls back to the bucket id or name when window is absent", () => {
  const result = parseUsage(report([{ name: "Gemini Models", buckets: [
    { id: "gemini-weekly", name: "x", remaining_fraction: 0.5, reset_time: "2026-12-13T14:09:03Z" },
    { id: "x", name: "Five Hour Limit Remaining", remaining_fraction: 0.5, reset_time: "2026-12-13T14:09:03Z" },
  ] }]));
  expect(result?.groups[0]?.windows.map((w) => w.kind)).toEqual(["weekly", "five-hour"]);
});

test("keeps an extra model-specific group under its own slug", () => {
  const result = parseUsage(report([{ name: "Gemini 4 Argon", buckets: [bucket("a", "weekly", 0.5)] }]));
  expect(result?.groups.map((g) => [g.id, g.label])).toEqual([["gemini-4-argon", "Gemini 4 Argon"]]);
});

test.each([
  ["a failed status", report([gemini], { status: "ERROR" })],
  ["another command", report([gemini], { command: { name: "help", data: { groups: [gemini] } } })],
  ["truncated JSON", report([gemini]).slice(0, 60)],
  ["non-JSON text", "Quota:\nGemini Models\tWeekly 100%"],
  ["no groups", report([])],
])("returns nothing for %s", (_name, text) => {
  expect(parseUsage(text)).toBeUndefined();
});

test("an unused bucket with the epoch as reset time resets one full window from now", () => {
  const now = Date.parse("2026-12-06T19:00:00Z");
  const result = parseUsage(report([{ name: "Claude and GPT models", buckets: [
    bucket("t-w", "weekly", 1, "1970-01-01T00:00:00Z"), bucket("t-5", "5h", 1, "1970-01-01T00:00:00Z"),
  ] }]), now);
  expect(result?.groups[0]?.windows).toEqual([
    { kind: "weekly", usedPercent: 0, resetAt: 1796583600 + 604800, windowSeconds: 604800 },
    { kind: "five-hour", usedPercent: 0, resetAt: 1796583600 + 18000, windowSeconds: 18000 },
  ]);
});
