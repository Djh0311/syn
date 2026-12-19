// @vitest-environment happy-dom
import { act, createElement as h } from "react";
import { createRoot, type Root } from "react-dom/client";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import * as store from "../../store/workbenchStore";
import { ManusConfigDrawer } from "./ManusConfigDrawer";

let root: Root;
let host: HTMLDivElement;
const initialState = store.useWorkbench.getState();

beforeEach(() => {
  vi.stubGlobal("IS_REACT_ACT_ENVIRONMENT", true);
  host = document.createElement("div");
  document.body.append(host);
  root = createRoot(host);
  store.useWorkbench.setState(
    {
      ...initialState,
      nodes: {
        "local-18940": {
          config: { nodeId: "local-18940", label: "WSL", baseUrl: "http://127.0.0.1:18940", token: "tok", isLocal: true },
          status: "online",
        },
      },
      selected: { nodeId: "local-18940", threadId: "t1" },
    },
    true,
  );
});

afterEach(async () => {
  await act(async () => root.unmount());
  host.remove();
  document.body.replaceChildren();
  store.useWorkbench.setState(initialState, true);
  vi.restoreAllMocks();
  vi.unstubAllGlobals();
});

async function flush() {
  await act(async () => {
    await Promise.resolve();
    await Promise.resolve();
  });
}

function setInputValue(input: HTMLInputElement, value: string) {
  const setter = Object.getOwnPropertyDescriptor(HTMLInputElement.prototype, "value")?.set;
  setter?.call(input, value);
  input.dispatchEvent(new Event("input", { bubbles: true }));
}

describe("ManusConfigDrawer (L4)", () => {
  it("loads config + task list, saves encrypted key, tests connection, syncs task, and clears key", async () => {
    let configured = true;
    const calls: Array<{ capId: string; input: Record<string, unknown> }> = [];
    const spy = vi.spyOn(store, "invokeCapability").mockImplementation(async (_nodeId, capId, input = {}) => {
      calls.push({ capId, input });
      if (capId === "manus_config_get") {
        return {
          idempotentReplay: false,
          result: {
            configured,
            ...(configured ? { keyHint: "sk-m...1234" } : {}),
            baseUrl: "https://api.manus.ai/v1",
            lastTestedAt: "2026-12-09T04:00:00.000Z",
            lastTestOk: true,
          },
        };
      }
      if (capId === "manus_tasks_list") {
        return {
          idempotentReplay: false,
          result: {
            ok: true,
            total: 2,
            truncatedCount: 0,
            updatedAt: "2026-12-09T04:10:00.000Z",
            tasks: [
              {
                taskId: "t-run-1",
                status: "running",
                title: "竞品分析",
                promptSummary: "分析 2026 AI 浏览器",
                createdAt: "2026-12-09T04:05:00.000Z",
                updatedAt: "2026-12-09T04:06:00.000Z",
                artifacts: [],
              },
              {
                taskId: "t-done-2",
                status: "completed",
                promptSummary: "生成周报",
                createdAt: "2026-12-09T03:00:00.000Z",
                updatedAt: "2026-12-09T03:30:00.000Z",
                completedAt: "2026-12-09T03:30:00.000Z",
                downloadDir: "/tmp/proj/manus-out",
                artifacts: [{ name: "report.md" }],
              },
            ],
          },
        };
      }
      if (capId === "manus_config_set") {
        configured = !input.clearKey;
        return {
          idempotentReplay: false,
          result: {
            configured,
            ...(configured ? { keyHint: "sk-n...9999" } : {}),
            baseUrl: String(input.baseUrl ?? "https://api.manus.ai/v1"),
          },
        };
      }
      if (capId === "manus_config_test") {
        return {
          idempotentReplay: false,
          result: {
            ok: true,
            message: "连接成功 (25ms)",
            latencyMs: 25,
            status: { configured: true, keyHint: "sk-n...9999", baseUrl: "https://api.manus.ai/v1", lastTestOk: true },
          },
        };
      }
      if (capId === "manus_status") {
        return {
          idempotentReplay: false,
          result: {
            ok: true,
            source: "remote",
            task: {
              taskId: "t-run-1",
              status: "completed",
              title: "竞品分析",
              promptSummary: "分析 2026 AI 浏览器",
              createdAt: "2026-12-09T04:05:00.000Z",
              updatedAt: "2026-12-09T04:12:00.000Z",
              completedAt: "2026-12-09T04:12:00.000Z",
              artifacts: [],
            },
          },
        };
      }
      return { idempotentReplay: false, result: {} };
    });

    const onClose = vi.fn();
    await act(async () => {
      root.render(h(ManusConfigDrawer, { open: true, onClose, nodeId: "local-18940" }));
    });
    await flush();

    expect(spy).toHaveBeenCalled();
    expect(host.querySelector('[data-testid="manus-config-badge"]')?.textContent).toContain("sk-m...1234");
    expect(host.querySelector('[data-testid="manus-task-t-run-1"]')?.textContent).toContain("运行中");
    expect(host.querySelector('[data-testid="manus-task-t-done-2"]')?.textContent).toContain("/tmp/proj/manus-out");

    // Save new key
    const keyInput = host.querySelector('[data-testid="manus-api-key-input"]') as HTMLInputElement;
    expect(keyInput.type).toBe("password");
    await act(async () => {
      setInputValue(keyInput, "sk-new-manus-key-9999");
    });
    await act(async () => {
      (host.querySelector('[data-testid="manus-save-btn"]') as HTMLButtonElement).click();
    });
    await flush();
    expect(keyInput.value).toBe("");
    expect(host.querySelector('[data-testid="manus-config-badge"]')?.textContent).toContain("sk-n...9999");

    // Test connection
    await act(async () => {
      (host.querySelector('[data-testid="manus-test-btn"]') as HTMLButtonElement).click();
    });
    await flush();
    expect(host.querySelector('[data-testid="manus-feedback"]')?.textContent).toContain("连接成功 (25ms)");

    // Sync running task
    await act(async () => {
      (host.querySelector('[data-testid="manus-sync-t-run-1"]') as HTMLButtonElement).click();
    });
    await flush();
    expect(host.querySelector('[data-testid="manus-task-t-run-1"]')?.textContent).toContain("已完成");

    // Clear key
    await act(async () => {
      (host.querySelector('[data-testid="manus-clear-btn"]') as HTMLButtonElement).click();
    });
    await flush();
    expect(host.querySelector('[data-testid="manus-config-badge"]')?.textContent).toContain("未配置");

    expect(calls.map((c) => c.capId)).toEqual([
      "manus_config_get",
      "manus_tasks_list",
      "manus_config_set",
      "manus_config_test",
      "manus_status",
      "manus_config_set",
    ]);
  });
});
