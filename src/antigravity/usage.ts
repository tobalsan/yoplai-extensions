// Parses the JSON of `agy -p /usage --output-format json`.
//
// The group naming and window-name aliases are derived from CodexBar
// (https://github.com/steipete/CodexBar), MIT License:
//
// Copyright (c) 2026 Peter Steinberger
//
// Permission is hereby granted, free of charge, to any person obtaining a copy
// of this software and associated documentation files (the "Software"), to deal
// in the Software without restriction, including without limitation the rights
// to use, copy, modify, merge, publish, distribute, sublicense, and/or sell
// copies of the Software, and to permit persons to whom the Software is
// furnished to do so, subject to the following conditions:
//
// The above copyright notice and this permission notice shall be included in all
// copies or substantial portions of the Software.
//
// THE SOFTWARE IS PROVIDED "AS IS", WITHOUT WARRANTY OF ANY KIND, EXPRESS OR
// IMPLIED, INCLUDING BUT NOT LIMITED TO THE WARRANTIES OF MERCHANTABILITY,
// FITNESS FOR A PARTICULAR PURPOSE AND NONINFRINGEMENT. IN NO EVENT SHALL THE
// AUTHORS OR COPYRIGHT HOLDERS BE LIABLE FOR ANY CLAIM, DAMAGES OR OTHER
// LIABILITY, WHETHER IN AN ACTION OF CONTRACT, TORT OR OTHERWISE, ARISING FROM,
// OUT OF OR IN CONNECTION WITH THE SOFTWARE OR THE USE OR OTHER DEALINGS IN THE
// SOFTWARE.
import { z } from "zod";
import type { RuntimeQuota, RuntimeQuotaWindow } from "../local-cli/runtime.js";

const bucketSchema = z.object({
  id: z.string().optional(),
  name: z.string().optional(),
  window: z.string().optional(),
  remaining_fraction: z.unknown().optional(),
  reset_time: z.unknown().optional(),
  disabled: z.boolean().optional(),
});
const reportSchema = z.object({
  status: z.literal("SUCCESS"),
  command: z.object({
    name: z.literal("usage"),
    data: z.object({ groups: z.array(z.object({ name: z.string(), buckets: z.array(z.unknown()).default([]) })) }),
  }),
});

function windowKind(text: string | undefined): RuntimeQuotaWindow["kind"] | undefined {
  const value = text?.toLowerCase().trim();
  if (!value) return undefined;
  if (/(^|[^a-z0-9])(5h|5-hour|five[- ]hour|session)([^a-z0-9]|$)/.test(value) || /five hour|5-hour/.test(value)) return "five-hour";
  if (/weekly/.test(value)) return "weekly";
  return undefined;
}

function groupIdentity(name: string): { id: string; label: string } {
  const lower = name.toLowerCase();
  if (lower.includes("gemini") && !/\d/.test(lower)) return { id: "gemini", label: "Gemini" };
  if (lower.includes("claude") || lower.includes("gpt")) return { id: "claude-gpt", label: "Claude/GPT" };
  return { id: lower.trim().replace(/[^a-z0-9]+/g, "-").replace(/^-|-$/g, "") || "other", label: name.trim() };
}

function parseBucket(raw: unknown, now: number): RuntimeQuotaWindow | undefined {
  const parsed = bucketSchema.safeParse(raw);
  if (!parsed.success || parsed.data.disabled) return undefined;
  const bucket = parsed.data;
  const fraction = bucket.remaining_fraction;
  if (typeof fraction !== "number" || !Number.isFinite(fraction)) return undefined;
  const reset = typeof bucket.reset_time === "string" ? Date.parse(bucket.reset_time) : Number.NaN;
  if (!Number.isFinite(reset)) return undefined;
  const kind = windowKind(bucket.window) ?? windowKind(bucket.id) ?? windowKind(bucket.name);
  if (!kind) return undefined;
  const windowSeconds = kind === "weekly" ? 604800 : 18000;
  return {
    kind,
    usedPercent: Math.round((1 - Math.min(1, Math.max(0, fraction))) * 1e6) / 1e4,
    // agy reports the epoch (1970) as reset time for an unused window: it has not started, so a full window from now.
    resetAt: reset <= 0 ? Math.floor(now / 1000) + windowSeconds : Math.floor(reset / 1000),
    windowSeconds,
  };
}

/** `undefined` when the text is not a successful usage report or has no usable bucket. */
export function parseUsage(text: string, now: number = Date.now()): RuntimeQuota | undefined {
  let json: unknown;
  try {
    json = JSON.parse(text);
  } catch {
    return undefined;
  }
  const report = reportSchema.safeParse(json);
  if (!report.success) return undefined;
  const groups = report.data.command.data.groups.flatMap((group) => {
    const windows = group.buckets.flatMap((bucket) => parseBucket(bucket, now) ?? []);
    return windows.length ? [{ ...groupIdentity(group.name), windows }] : [];
  });
  return groups.length ? { groups } : undefined;
}
