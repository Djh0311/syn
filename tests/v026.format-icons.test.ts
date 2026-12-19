// @vitest-environment happy-dom
import { randomUUID } from "node:crypto";
import { readFileSync } from "node:fs";
import { act, createElement, Fragment } from "react";
import { createRoot } from "react-dom/client";
import { expect, it } from "vitest";
import {
  formatBytes,
  formatCompactTokens,
  formatDuration,
  formatMessageTime,
  formatRelativeTime,
  formatTime,
} from "../src/shared/format";
import {
  ClaudeIcon,
  FactoryIcon,
  GeminiIcon,
  ModelVendorIcon,
  ProviderBrandIcon,
  WarpIcon,
} from "../src/renderer/widgets/BrandIcons";
import {
  CreateBotRequest,
  HandoffRequest,
  isPublicMcpOAuthUrl,
  SendBotMessageRequest,
  UpdateBotRequest,
} from "../src/shared/protocol";

it("formats compact token counts with uppercase K/M/B units", () => {
  expect(formatCompactTokens(0)).toBe("0");
  expect(formatCompactTokens(950)).toBe("950");
  expect(formatCompactTokens(12_400)).toBe("12.4K");
  expect(formatCompactTokens(1_000_000)).toBe("1.0M");
  expect(formatCompactTokens(1_000_000, { trimTrailingZero: true })).toBe("1M");
  expect(formatCompactTokens(1_500_000)).toBe("1.5M");
  expect(formatCompactTokens(1_500_000_000)).toBe("1.5B");
  expect(formatCompactTokens(999_950)).toBe("1.0M");
  expect(formatCompactTokens(999_950_000)).toBe("1.0B");
  expect(formatCompactTokens(999_950, { trimTrailingZero: true })).toBe("1M");
  expect(formatCompactTokens(1_500_000, { decimals: 1, trimTrailingZero: true })).toBe("1.5M");
  expect(formatCompactTokens(200_000, { decimals: 1, trimTrailingZero: true })).toBe("200K");
  expect(formatCompactTokens(Number.NaN)).toBe("0");
  expect(formatCompactTokens(-1)).toBe("0");
  expect(formatCompactTokens(null, { fallback: "—" })).toBe("—");
});

it("keeps model context badges on one-decimal compact token formatting", () => {
  expect(readFileSync("src/renderer/widgets/ChatCore/ModelPicker.tsx", "utf8")).toContain(
    "formatCompactTokens(family.contextWindow, { decimals: 1, trimTrailingZero: true })",
  );
});

it("formats relative time in long and short styles without minute-only overflow", () => {
  const now = new Date(2026, 0, 15, 12, 0, 0).getTime();
  expect(formatRelativeTime(now - 30_000, { now })).toBe("刚刚");
  expect(formatRelativeTime(now + 5 * 60_000, { now })).toBe("刚刚");
  expect(formatRelativeTime(now - 12 * 60_000, { now })).toBe("12 分钟前");
  expect(formatRelativeTime(now - 3 * 3_600_000, { now })).toBe("3 小时前");
  expect(formatRelativeTime(now - 2 * 86_400_000, { now })).toBe("2 天前");
  expect(formatRelativeTime(now - 90 * 86_400_000, { now })).toBe("3 个月前");
  expect(formatRelativeTime(now - 365 * 86_400_000, { now })).toBe("1 年前");
  expect(formatRelativeTime(now - 12 * 60_000, { now, style: "short" })).toBe("12分");
  expect(formatRelativeTime(now - 3 * 3_600_000, { now, style: "short" })).toBe("3时");
  expect(formatRelativeTime(now - 2 * 86_400_000, { now, style: "short" })).toBe("2天");
  expect(formatRelativeTime(now - 90 * 86_400_000, { now, style: "short" })).toBe("3月");
  expect(formatRelativeTime(now - 365 * 86_400_000, { now, style: "short" })).toBe("1年");
  expect(formatRelativeTime(now - 14 * 86_400_000, { now })).not.toContain("分钟前");
  expect(formatRelativeTime("not-a-date", { now })).toBe("—");
  expect(formatRelativeTime(now + 11 * 60_000, { now })).toBe("—");
});

it("formats durations across milliseconds, seconds, minutes and hours", () => {
  expect(formatDuration(0)).toBe("0ms");
  expect(formatDuration(320)).toBe("320ms");
  expect(formatDuration(320, { subSecondUnit: "s" })).toBe("0.3s");
  expect(formatDuration(1_200)).toBe("1.2s");
  expect(formatDuration(15_200)).toBe("15.2s");
  expect(formatDuration(15_000)).toBe("15s");
  expect(formatDuration(150_000)).toBe("2m 30s");
  expect(formatDuration(120_000)).toBe("2m");
  expect(formatDuration(3_720_000)).toBe("1h 2m");
  expect(formatDuration(-1)).toBe("");
  expect(formatDuration(null, { fallback: "—" })).toBe("—");
});

it("formats light message timestamps by calendar distance", () => {
  const now = new Date(2026, 11, 15, 18, 0, 0);
  expect(formatMessageTime(new Date(2026, 11, 15, 16, 21), now)).toBe("16:21");
  expect(formatMessageTime(new Date(2026, 11, 14, 16, 21), now)).toBe("昨天 16:21");
  expect(formatMessageTime(new Date(2026, 11, 1, 16, 21), now)).toBe("12/01 16:21");
  expect(formatMessageTime(new Date(2025, 11, 1, 16, 21), now)).toBe("2025/12/01 16:21");
});

it("keeps the migrated Chinese formatTime semantics", () => {
  const now = new Date(2026, 11, 15, 18, 0, 0);
  expect(formatTime(new Date(2026, 11, 15, 16, 21), "", now)).toBe("今天 16:21");
  expect(formatTime(new Date(2026, 11, 14, 16, 21), "", now)).toBe("昨天 16:21");
  expect(formatTime(new Date(2026, 10, 26, 16, 21), "", now)).toBe("11月26日 16:21");
  expect(formatTime(new Date(2025, 10, 26, 16, 21), "", now)).toBe("2025年11月26日 16:21");
  expect(formatTime("bad-value")).toBe("bad-value");
  expect(formatTime("bad-value", "—")).toBe("—");
});

it("formats bytes through B/KB/MB/GB/TB", () => {
  expect(formatBytes(512)).toBe("512 B");
  expect(formatBytes(12.4 * 1024)).toBe("12.4 KB");
  expect(formatBytes(340 * 1024 ** 2)).toBe("340 MB");
  expect(formatBytes(1.4 * 1024 ** 3)).toBe("1.4 GB");
  expect(formatBytes(1.2 * 1024 ** 4)).toBe("1.2 TB");
  expect(formatBytes(1500 * 1024 ** 2)).toBe("1.5 GB");
  expect(formatBytes(null, { fallback: "未知" })).toBe("未知");
});

it("renders multiple Gemini icons with distinct gradient ids", async () => {
  Object.assign(globalThis, { IS_REACT_ACT_ENVIRONMENT: true });
  const host = document.createElement("div");
  document.body.append(host);
  const root = createRoot(host);
  try {
    await act(async () => root.render(createElement(Fragment, null, createElement(GeminiIcon), createElement(GeminiIcon))));
    const gradients = [...host.querySelectorAll("linearGradient")];
    const ids = gradients.map((node) => node.id);
    expect(ids).toHaveLength(2);
    expect(ids[0]).not.toBe(ids[1]);
    expect(ids.every((id) => id.startsWith("syn-gemini-grad-"))).toBe(true);
    const fills = [...host.querySelectorAll("path")].map((node) => node.getAttribute("fill"));
    expect(fills).toEqual(ids.map((id) => `url(#${id})`));
  } finally {
    await act(async () => root.unmount());
    host.remove();
  }
});

it("maps bare Claude model names and Factory/Warp aliases to brand icons", () => {
  for (const modelId of ["opus", "sonnet", "haiku"]) {
    expect(ModelVendorIcon({ modelId }).type).toBe(ClaudeIcon);
  }
  expect(ModelVendorIcon({ modelId: "factory" }).type).toBe(FactoryIcon);
  expect(ModelVendorIcon({ modelId: "droid" }).type).toBe(FactoryIcon);
  expect(ModelVendorIcon({ modelId: "warp" }).type).toBe(WarpIcon);
  expect(ModelVendorIcon({ modelId: "oz" }).type).toBe(WarpIcon);
  expect(ProviderBrandIcon({ id: "factory" }).type).toBe(FactoryIcon);
  expect(ProviderBrandIcon({ id: "warp" }).type).toBe(WarpIcon);
});

it("keeps handoff notes verbatim and allows localhost OAuth callback ports", () => {
  const note = "cmd --token=$FOO";
  expect(HandoffRequest.parse({ targetEntryId: "claude", note }).note).toBe(note);
  expect(isPublicMcpOAuthUrl("http://127.0.0.1:3425/cb")).toBe(true);
  expect(isPublicMcpOAuthUrl("https://auth.example.com/authorize?response_type=code&client_id=client&state=sk-proj-abcdefghijklmnop")).toBe(true);
  expect(isPublicMcpOAuthUrl("https://user:pass@auth.example.com/authorize")).toBe(false);
  expect(isPublicMcpOAuthUrl("https://auth.example.com/authorize#fragment")).toBe(false);
  expect(isPublicMcpOAuthUrl("http://example.com/authorize")).toBe(false);
});

it("accepts bot compatibility defaults and first-turn main-composer parameters", () => {
  expect(CreateBotRequest.parse({ name: "bot", mode: "persistent", entryId: "claude" }).allowedCommands).toEqual([]);
  expect(UpdateBotRequest.safeParse({}).success).toBe(false);
  expect(UpdateBotRequest.safeParse({name:"ok",unsupported:true}).success).toBe(false);
  expect(UpdateBotRequest.parse({enabled:false})).toEqual({enabled:false});
  const body = {
    requestId: randomUUID(),
    text: "hi",
    workflowIds: ["wf"],
    referencedThreadIds: ["thread"],
    docRef: { relPath: "docs/a.md", title: "A", nodeId: "local" },
  };
  expect(SendBotMessageRequest.parse(body)).toMatchObject(body);
});
