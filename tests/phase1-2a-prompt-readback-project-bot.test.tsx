// @vitest-environment happy-dom
(globalThis as { IS_REACT_ACT_ENVIRONMENT?: boolean }).IS_REACT_ACT_ENVIRONMENT = true;
import fs from "node:fs";
import http from "node:http";
import os from "node:os";
import path from "node:path";
import { randomUUID } from "node:crypto";
import { act, createElement as h } from "react";
import { createRoot, type Root } from "react-dom/client";
import WsClient from "ws";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import type { Entry } from "../src/kernel/acpEntries";
import type { TranscriptItem, WsEventPayload } from "../src/shared/protocol";
import * as P from "../src/shared/protocol";
import { RemoteKernelClient } from "../src/shared/remoteClient";
import * as workbenchStore from "../src/renderer/store/workbenchStore";
import { TurnScrubber } from "../src/renderer/widgets/ChatCore/TurnScrubber";
import { MachineModal } from "../src/renderer/widgets/MachineModal";
import { fixture } from "./kernelFixture";

function nodeFetch(input: RequestInfo | URL, init: RequestInit = {}): Promise<Response> {
  const url = input instanceof Request ? new URL(input.url) : new URL(String(input));
  const method = init.method ?? (input instanceof Request ? input.method : "GET");
  const reqHeaders = new Headers(input instanceof Request ? input.headers : init.headers);
  if (init.headers) {
    new Headers(init.headers).forEach((v, k) => reqHeaders.set(k, v));
  }
  const headersObj: Record<string, string> = {};
  reqHeaders.forEach((v, k) => {
    headersObj[k] = v;
  });
  return new Promise((resolve, reject) => {
    const req = http.request(url, { method, headers: headersObj, signal: init.signal ?? undefined }, (res) => {
      const chunks: Buffer[] = [];
      res.on("data", (chunk: Buffer) => chunks.push(chunk));
      res.on("end", () => {
        const body = Buffer.concat(chunks);
        const resHeaders = new Headers();
        for (const [k, v] of Object.entries(res.headers)) {
          if (Array.isArray(v)) {
            for (const item of v) resHeaders.append(k, item);
          } else if (v !== undefined) {
            resHeaders.set(k, v);
          }
        }
        const status = res.statusCode ?? 500;
        resolve(new Response([204, 205, 304].includes(status) ? null : body, { status, headers: resHeaders }));
      });
    });
    req.on("error", reject);
    if (typeof init.body === "string") req.write(init.body);
    else if (init.body instanceof Uint8Array) req.write(init.body);
    req.end();
  });
}

const at = "2026-12-13T09:00:00.000Z";

function makeAgyEntry(command: string, args: string[]): Entry {
  return {
    id: "agy",
    label: "AGY",
    command,
    args,
    installed: true,
    automationAllowed: true,
    capabilities: { nativeCompact: true, mcp: true, loadSession: true, cancel: true },
    models: [
      {
        modelId: "gemini-4-neon-high",
        name: "Gemini 4 Neon (high)",
        enabled: true,
      },
    ],
  };
}

function build1853Prompt(): string {
  const prefix = "背景说明与第一批约束：".padEnd(615, "甲");
  const boundary = "暂不修改业务代码";
  const restLen = 1853 - prefix.length - boundary.length;
  const suffix = ("，请先完成核对与回归验证。").padEnd(restLen, "乙");
  const full = prefix + boundary + suffix;
  if (full.length !== 1853) throw new Error(`Expected 1853 chars, got ${full.length}`);
  if (full.indexOf(boundary) !== 615) throw new Error(`Expected boundary at 615, got ${full.indexOf(boundary)}`);
  return full;
}

describe("Phase 1-2a: prompt truncation readback & project assistant switch", () => {
  const roots: Root[] = [];
  const hosts: HTMLElement[] = [];

  const origFetch = globalThis.fetch;

  beforeEach(() => {
    vi.restoreAllMocks();
    (globalThis as { IS_REACT_ACT_ENVIRONMENT?: boolean }).IS_REACT_ACT_ENVIRONMENT = true;
    globalThis.fetch = nodeFetch;
  });

  afterEach(async () => {
    globalThis.fetch = origFetch;
    for (const r of roots.splice(0)) {
      await act(async () => r.unmount());
    }
    for (const el of hosts.splice(0)) el.remove();
  });

  it("marks >500 char prompts as truncated in index & TurnScrubber, and reads full prompt + context via read_thread & syn CLI even on archived 12k+ threads", async () => {
    const token = randomUUID();
    const f = await fixture({ authToken: token });
    const client = new RemoteKernelClient(f.url, { token, fetch: nodeFetch as typeof fetch });
    const proj = await client.createProject({ name: "ReadbackProj", cwd: f.root });
    const thread = await client.createThread({ projectId: proj.projectId, entryId: "mock", title: "长对话归档测试" });

    const longText = build1853Prompt();
    const shortText = "最后确认：按沙箱结果推进即可。";
    const items: TranscriptItem[] = [];
    for (let i = 0; i < 6000; i++) {
      items.push({
        type: "assistant",
        itemId: `a-pre-${i}`,
        threadId: thread.threadId,
        text: `历史分析条目 ${i}`,
        createdAt: at,
      });
    }
    items.push({
      type: "user",
      itemId: "u-long-constraint",
      threadId: thread.threadId,
      text: longText,
      attachments: [{ relPath: "docs/plan.md", name: "plan.md", mimeType: "text/markdown", sizeBytes: 128 }],
      createdAt: at,
    });
    items.push({
      type: "assistant",
      itemId: "a-after-long",
      threadId: thread.threadId,
      text: "收到，已记下第 615 字处的「暂不修改业务代码」边界。",
      createdAt: at,
    });
    items.push({
      type: "user",
      itemId: "u-followup",
      threadId: thread.threadId,
      text: "改口补充：只补测试与报告，不动线上配置。",
      createdAt: at,
    });
    for (let i = 0; i < 6050; i++) {
      items.push({
        type: "thought",
        itemId: `th-post-${i}`,
        threadId: thread.threadId,
        text: `后续推理 ${i}`,
        createdAt: at,
      });
    }
    items.push({
      type: "user",
      itemId: "u-short",
      threadId: thread.threadId,
      text: shortText,
      createdAt: at,
    });

    fs.mkdirSync(path.join(f.dataDir, "threads"), { recursive: true });
    fs.writeFileSync(
      path.join(f.dataDir, "threads", `${thread.threadId}.jsonl`),
      items.map((item) => JSON.stringify(item)).join("\n") + "\n",
      "utf8",
    );

    // 1. Check 500-char index truncation flags
    const fullDetail = await client.getThreadDetail(thread.threadId);
    expect(fullDetail.userPrompts).toHaveLength(3);
    const longSummary = fullDetail.userPrompts!.find((p) => p.itemId === "u-long-constraint")!;
    const shortSummary = fullDetail.userPrompts!.find((p) => p.itemId === "u-short")!;
    expect(longSummary.text.length).toBe(500);
    expect(longSummary.text).not.toContain("暂不修改业务代码");
    expect(longSummary.truncated).toBe(true);
    expect(longSummary.totalChars).toBe(1853);
    expect(shortSummary.truncated).toBe(false);
    expect(shortSummary.totalChars).toBe(shortText.length);

    // 2. Check TurnScrubber displays truncation badge on hover/focus preview
    const host = document.createElement("div");
    const scrollEl = document.createElement("div");
    document.body.append(host, scrollEl);
    hosts.push(host, scrollEl);
    const root = createRoot(host);
    roots.push(root);
    await act(async () => {
      root.render(
        h(TurnScrubber, {
          items: [],
          allPrompts: fullDetail.userPrompts,
          scroll: { current: scrollEl },
        }),
      );
    });
    const tick1 = host.querySelector<HTMLButtonElement>('button[aria-label="跳转提问 1"]')!;
    const tick3 = host.querySelector<HTMLButtonElement>('button[aria-label="跳转提问 3"]')!;
    expect(tick1.dataset.truncated).toBe("true");
    expect(tick3.dataset.truncated).toBeUndefined();

    await act(async () => {
      tick1.dispatchEvent(new MouseEvent("mouseover", { bubbles: true }));
    });
    const truncatedBadge = host.querySelector('[data-testid="turn-scrubber-truncated"]');
    expect(truncatedBadge?.textContent).toContain("已截断 · 共 1853 字");

    await act(async () => {
      tick3.dispatchEvent(new MouseEvent("mouseover", { bubbles: true }));
    });
    expect(host.querySelector('[data-testid="turn-scrubber-truncated"]')).toBeNull();

    // 3. Archive the 12,054-item thread and verify read_thread itemId + around & userOnly
    const archivedThread = await client.updateThread(thread.threadId, { archived: true });
    expect(archivedThread.archived).toBe(true);

    const windowRes = await client.invokeCapability("read_thread", {
      threadId: thread.threadId,
      itemId: "u-long-constraint",
      around: 2,
    });
    const windowDetail = P.ThreadDetail.parse(windowRes.result);
    expect(windowDetail.anchorPresent).toBe(true);
    expect(windowDetail.totalItems).toBe(items.length);
    expect(windowDetail.items.map((i) => i.itemId)).toEqual([
      "a-pre-5998",
      "a-pre-5999",
      "u-long-constraint",
      "a-after-long",
      "u-followup",
    ]);
    const targetItem = windowDetail.items.find((i) => i.itemId === "u-long-constraint");
    expect(targetItem?.type).toBe("user");
    if (targetItem?.type === "user") {
      expect(targetItem.text).toBe(longText);
      expect(targetItem.text.slice(615, 623)).toBe("暂不修改业务代码");
      expect(targetItem.attachments).toHaveLength(1);
    }

    const missingRes = await client.invokeCapability("read_thread", {
      threadId: thread.threadId,
      itemId: "u-not-found",
    });
    const missingDetail = P.ThreadDetail.parse(missingRes.result);
    expect(missingDetail.anchorPresent).toBe(false);
    expect(missingDetail.items).toEqual([]);

    const userOnlyRes = await client.invokeCapability("read_thread", {
      threadId: thread.threadId,
      userOnly: true,
    });
    const userOnlyDetail = P.ThreadDetail.parse(userOnlyRes.result);
    expect(userOnlyDetail.items).toHaveLength(3);
    expect(userOnlyDetail.items.every((i) => i.type === "user")).toBe(true);
    expect(userOnlyDetail.items[0]?.type === "user" && userOnlyDetail.items[0].text).toBe(longText);
    expect(userOnlyDetail.items[0]?.type === "user" && userOnlyDetail.items[0].attachments).toHaveLength(1);
    expect(userOnlyDetail.items[1]?.type === "user" && userOnlyDetail.items[1].text).toContain("改口补充");

    // 4. Verify synCli.ts supports `syn threads read --item-id --around --user-only`
    const prevArgv = process.argv;
    const prevToken = process.env.SYN_V2_AUTH_TOKEN;
    const prevUrl = process.env.SYN_V2_URL;
    const prevDataDir = process.env.SYN_V2_DATA_DIR;
    const prevWorker = (globalThis as { __vitest_worker__?: unknown }).__vitest_worker__;
    const logLines: string[] = [];
    const errLines: string[] = [];
    const logSpy = vi.spyOn(console, "log").mockImplementation((msg?: unknown) => {
      logLines.push(String(msg ?? ""));
    });
    const errSpy = vi.spyOn(console, "error").mockImplementation((msg?: unknown) => {
      errLines.push(String(msg ?? ""));
    });
    try {
      process.env.SYN_V2_AUTH_TOKEN = token;
      process.env.SYN_V2_URL = f.url;
      process.env.SYN_V2_DATA_DIR = f.dataDir;

      const runCli = async (args: string[]) => {
        logLines.length = 0;
        errLines.length = 0;
        process.argv = ["node", "syn", ...args];
        vi.resetModules();
        (globalThis as { __vitest_worker__?: unknown }).__vitest_worker__ = undefined;
        try {
          await import("../src/cli/synCli");
        } finally {
          (globalThis as { __vitest_worker__?: unknown }).__vitest_worker__ = prevWorker;
        }
        await expect.poll(() => logLines.length + errLines.length, { timeout: 5000 }).toBeGreaterThan(0);
        if (errLines.length > 0 && logLines.length === 0) {
          throw new Error(`synCli stderr: ${errLines.join("\n")}`);
        }
        return P.ThreadDetail.parse(JSON.parse(logLines[0]!));
      };

      const cliWindow = await runCli([
        "threads",
        "read",
        thread.threadId,
        "--item-id",
        "u-long-constraint",
        "--around",
        "1",
        "--json",
      ]);
      expect(cliWindow.anchorPresent).toBe(true);
      expect(cliWindow.items.map((i) => i.itemId)).toEqual([
        "a-pre-5999",
        "u-long-constraint",
        "a-after-long",
      ]);

      const cliUserOnly = await runCli(["threads", "read", thread.threadId, "--user-only", "--json"]);
      expect(cliUserOnly.items).toHaveLength(3);
      expect(cliUserOnly.items[0]?.type === "user" && cliUserOnly.items[0].text).toContain("暂不修改业务代码");
    } finally {
      logSpy.mockRestore();
      errSpy.mockRestore();
      process.argv = prevArgv;
      if (prevToken === undefined) delete process.env.SYN_V2_AUTH_TOKEN;
      else process.env.SYN_V2_AUTH_TOKEN = prevToken;
      if (prevUrl === undefined) delete process.env.SYN_V2_URL;
      else process.env.SYN_V2_URL = prevUrl;
      if (prevDataDir === undefined) delete process.env.SYN_V2_DATA_DIR;
      else process.env.SYN_V2_DATA_DIR = prevDataDir;
      (globalThis as { __vitest_worker__?: unknown }).__vitest_worker__ = prevWorker;
    }
  });

  it("creates persistent Gemini 4 Neon (AGY) project assistant when enableProjectAssistant is true, projects assistantBotId, and skips when false", async () => {
    const tempBase = fs.mkdtempSync(path.join(os.tmpdir(), "syn-2a-proj-bot-"));
    const proj1Dir = path.join(tempBase, "proj-on");
    const proj2Dir = path.join(tempBase, "proj-off");
    fs.mkdirSync(proj1Dir, { recursive: true });
    fs.mkdirSync(proj2Dir, { recursive: true });

    const token = randomUUID();
    const f = await fixture({
      authToken: token,
      entries: [
        {
          id: "mock",
          label: "mock",
          command: process.execPath,
          args: ["-e", "process.exit(0)"],
          installed: true,
          capabilities: { nativeCompact: false, mcp: true, loadSession: true, cancel: true },
          models: [],
        },
        makeAgyEntry(process.execPath, ["-e", "process.exit(0)"]),
      ],
    });
    const client = new RemoteKernelClient(f.url, {
      token,
      fetch: nodeFetch as typeof fetch,
      WebSocket: WsClient as unknown as typeof WebSocket,
    });

    const events: WsEventPayload[] = [];
    const snapInit = await client.snapshot();
    const ws = await client.openSocket(snapInit.epoch, snapInit.seq, new AbortController().signal);
    ws.onmessage = (msg) => {
      const parsed = JSON.parse(String(msg.data));
      if (parsed.type === "event") events.push(parsed.event);
    };
    await new Promise<void>((resolve) => {
      ws.onopen = () => resolve();
    });
    try {
      const createdOn = await client.createProject({
        name: "核心业务",
        cwd: proj1Dir,
        enableProjectAssistant: true,
      });
      expect(createdOn.assistantBotId).toBeTruthy();

      const bots = await client.listBots();
      const assistant = bots.find((b) => b.botId === createdOn.assistantBotId);
      expect(assistant).toBeDefined();
      expect(assistant).toMatchObject({
        name: "核心业务 · 项目助手",
        projectId: createdOn.projectId,
        entryId: "agy",
        modelId: "gemini-4-neon-high",
        mode: "persistent",
        enabled: true,
      });

      const recipe = await client.getBotRecipe(assistant!.botId);
      expect(recipe.content).toContain("每日晨报");
      expect(recipe.content).toContain("itemId");
      // v0.3.28 W2-4 需求变更：旧文案「2 小时空闲自动交接」已清理，改为「真实压缩次数驱动自动换窗交接」
      expect(recipe.content).toContain("自动换窗交接");
      // C2 项目助手固定配方 v2 变更：旧文案「不主动派工」→ 新文案明确区分「禁止主动派工（不准擅自开新任务） vs 授权内可以分工」
      expect(recipe.content).toContain("禁止主动派工");
      expect(recipe.content).toContain("授权内可以分工");

      await expect
        .poll(() =>
          [...events]
            .reverse()
            .find((e) => e.type === "project-updated" && e.project.projectId === createdOn.projectId),
        )
        .toBeTruthy();
      const projUpdatedEvent = [...events]
        .reverse()
        .find((e) => e.type === "project-updated" && e.project.projectId === createdOn.projectId);
      expect(projUpdatedEvent?.type === "project-updated" && projUpdatedEvent.project.assistantBotId).toBe(
        assistant!.botId,
      );

      const snap1 = await client.snapshot();
      expect(snap1.projects.find((p) => p.projectId === createdOn.projectId)?.assistantBotId).toBe(assistant!.botId);

      // Idempotent re-create on same cwd does not duplicate the bot
      const createdAgain = await client.createProject({
        name: "核心业务",
        cwd: proj1Dir,
        enableProjectAssistant: true,
      });
      expect(createdAgain.assistantBotId).toBe(assistant!.botId);
      expect((await client.listBots()).filter((b) => b.projectId === createdOn.projectId)).toHaveLength(1);

      // Disabling the bot clears assistantBotId projection
      await client.updateBot(assistant!.botId, { enabled: false });
      const snapDisabled = await client.snapshot();
      expect(snapDisabled.projects.find((p) => p.projectId === createdOn.projectId)?.assistantBotId).toBeNull();

      // Creating project with enableProjectAssistant: false does not create any bot
      const createdOff = await client.createProject({
        name: "无助手项目",
        cwd: proj2Dir,
        enableProjectAssistant: false,
      });
      expect(createdOff.assistantBotId).toBeNull();
      expect((await client.listBots()).filter((b) => b.projectId === createdOff.projectId)).toHaveLength(0);
    } finally {
      ws.close();
      fs.rmSync(tempBase, { recursive: true, force: true });
    }
  });

  it("renders MachineModal enableProjectAssistant Switch (default true) and forwards toggle state to createProject", async () => {
    // 旧预期 → 新预期（2026-12-17 第三波第 2 批拍板）：createProject 由返回 void 改为返回 ProjectRecord，供新建项目弹窗原地衔接 Harness 绑定/补齐
    const createProjectSpy = vi.spyOn(workbenchStore, "createProject").mockResolvedValue({
      projectId: "p-created", machineId: "n-local", name: "mock", cwd: "/tmp/mock",
      isSystem: false, archived: false, createdAt: at, updatedAt: at, assistantBotId: null,
    } as P.ProjectRecord);
    const closeSpy = vi.fn();

    workbenchStore.useWorkbench.setState({
      selected: undefined,
      nodes: {
        "n-local": {
          config: { nodeId: "n-local", label: "Mac", baseUrl: "http://127.0.0.1:18940", token: "t", isLocal: true },
          status: "online",
          snapshot: P.KernelSnapshot.parse({
            epoch: "e1",
            seq: 1,
            machine: { machineId: "m1", displayName: "Mac", osKind: "mac", hostname: "mac" },
            entries: [
              {
                id: "agy",
                label: "AGY",
                command: "agy",
                installed: true,
                capabilities: { nativeCompact: true, mcp: true, loadSession: true, cancel: true },
                models: [],
              },
            ],
            projects: [],
            threads: [],
            pendingApprovals: [],
            touchedFilesByThread: {},
          }),
        },
      },
    });

    const host = document.createElement("div");
    document.body.append(host);
    hosts.push(host);
    const root = createRoot(host);
    roots.push(root);

    await act(async () => {
      root.render(h(MachineModal, { kind: "project", close: closeSpy }));
    });

    const switchBtn = document.querySelector<HTMLButtonElement>('[data-testid="enable-project-assistant-switch"]')!;
    expect(switchBtn).toBeTruthy();
    expect(switchBtn.tagName).toBe("BUTTON");
    expect(switchBtn.getAttribute("role")).toBe("switch");
    expect(switchBtn.getAttribute("aria-checked")).toBe("true");
    expect(document.body.textContent).toContain("启用项目助手");
    expect(document.body.textContent).toContain("建立 Gemini 4 Neon（AGY）项目助手，仅在每日晨报取材与你主动联系时唤醒");

    const setInput = (input: HTMLInputElement, value: string) => {
      Object.getOwnPropertyDescriptor(HTMLInputElement.prototype, "value")!.set!.call(input, value);
      input.dispatchEvent(new Event("input", { bubbles: true }));
      input.dispatchEvent(new Event("change", { bubbles: true }));
    };

    const form = document.querySelector("form")!;
    const textInputs = form.querySelectorAll<HTMLInputElement>('input:not([type="checkbox"])');
    expect(textInputs).toHaveLength(2);

    await act(async () => {
      setInput(textInputs[0]!, "ProjA");
      setInput(textInputs[1]!, "/tmp/proj-a");
    });
    await act(async () => {
      form.dispatchEvent(new Event("submit", { bubbles: true, cancelable: true }));
    });
    expect(createProjectSpy).toHaveBeenLastCalledWith(
      "n-local",
      expect.objectContaining({
        name: "ProjA",
        cwd: "/tmp/proj-a",
        enableProjectAssistant: true,
      }),
    );

    // Re-render modal and toggle switch off
    await act(async () => {
      root.render(h(MachineModal, { kind: "project", close: closeSpy, key: "second" } as never));
    });
    const switchBtn2 = document.querySelector<HTMLButtonElement>('[data-testid="enable-project-assistant-switch"]')!;
    await act(async () => {
      switchBtn2.click();
    });
    expect(switchBtn2.getAttribute("aria-checked")).toBe("false");

    const form2 = document.querySelector("form")!;
    const textInputs2 = form2.querySelectorAll<HTMLInputElement>('input:not([type="checkbox"])');
    await act(async () => {
      setInput(textInputs2[0]!, "ProjB");
      setInput(textInputs2[1]!, "/tmp/proj-b");
    });
    await act(async () => {
      form2.dispatchEvent(new Event("submit", { bubbles: true, cancelable: true }));
    });
    expect(createProjectSpy).toHaveBeenLastCalledWith(
      "n-local",
      expect.objectContaining({
        name: "ProjB",
        cwd: "/tmp/proj-b",
        enableProjectAssistant: false,
      }),
    );
  });
});
